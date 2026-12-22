const express=require('express'),router=express.Router();
const logger=require('../utils/logger');
const{generateReceiptHTML}=require('../utils/pdf-template');
const{sendTokenRequestEmail}=require('../utils/email-sender');
const{visibilityFilter}=require('../utils/visibility');
const{notifyTokenRequest}=require('../utils/whatsapp');

// Has this property's token been paid? Supply's own record first (transfer date, NEFT
// reference, or Deal Terms sent), then the CRM's, which can hold a payment supply was never
// told about. With the CRM database unset or down, supply's record decides.
async function tokenPaid(p){
  if(p.deal_transfer_date||String(p.deal_neft_reference||'').trim()||p.token_deal_submitted_at)return true;
  const tmdPool=require('../db/tmdPool');
  if(!tmdPool)return false;
  try{
    const{rows}=await tmdPool.query(`SELECT 1 FROM finance_entries f JOIN deals d ON d.id=f.deal_id JOIN units u ON u.id=d.unit_id
      WHERE u.property_uid=$1 AND d.status<>'cancelled' AND f.kind='token_amount' AND f.booking_id IS NULL LIMIT 1`,[p.uid]);
    return rows.length>0;
  }catch(e){console.error('Token paid check (CRM):',e.message);return false}
}

module.exports=function(pool){
  router.get('/prefill/:uid',async(req,res)=>{
    try{const{rows}=await pool.query(`SELECT p.*,
        (SELECT email FROM users WHERE LOWER(name)=LOWER(p.assigned_by) AND is_active=TRUE LIMIT 1) AS assigned_by_email,
        (SELECT email FROM users WHERE LOWER(name)=LOWER(p.token_requested_by) AND is_active=TRUE LIMIT 1) AS token_requested_by_email
      FROM properties p WHERE p.uid=$1`,[req.params.uid]);
      if(!rows.length)return res.status(404).json({error:'UID not found'});res.json(rows[0])}catch(e){res.status(500).json({error:e.message})}
  });
  router.get('/uids',async(req,res)=>{
    try{const vis=visibilityFilter(req.user);const{rows}=await pool.query(`SELECT uid,city,society_name,unit_no,tower_no,owner_broker_name,contact_no FROM properties WHERE visit_submitted_at IS NOT NULL AND is_dead IS NOT TRUE AND is_token_refunded IS NOT TRUE AND replicated IS NOT TRUE${vis.clause} ORDER BY created_at DESC`,vis.params);res.json(rows)}catch(e){res.status(500).json({error:e.message})}
  });
  router.post('/submit',async(req,res)=>{
    try{
      const d=req.body;const isDraft=d.is_draft===true||d.is_draft==='true';
      const{rows}=await pool.query('SELECT * FROM properties WHERE uid=$1',[d.uid]);
      if(!rows.length)return res.status(404).json({error:'UID not found'});
      const oldRow=rows[0];const wasSubmitted=!!oldRow.token_submitted_at;
      // Form 3 is submitted once (22 Dec 2026); changes after that come with Send for approval,
      // which saves them first (for_approval). A plain second submit is refused (an old page
      // may still send one), except for admins.
      if(!isDraft&&wasSubmitted&&!oldRow.token_is_draft&&!d.for_approval&&!req.user?.is_admin)
        return res.status(409).json({error:'Already submitted. Change the details, then Send for approval: it saves them and sends the mail.'});
      // Owner Staying must say whether the owner will vacate (Form 6 asks it too).
      const ownerStaying=d.occupancy_status==='Owner Staying';
      const willVacate=ownerStaying&&['Yes','No'].includes(d.owner_will_vacate)?d.owner_will_vacate:null;
      if(!isDraft&&ownerStaying&&!willVacate)return res.status(400).json({error:'Select whether the owner will vacate the property'});
      // Tentative Key Handover Date: every case except Owner Staying + will not vacate.
      if(!isDraft&&d.occupancy_status&&!(ownerStaying&&willVacate==='No')&&!d.key_handover_date)
        return res.status(400).json({error:'Tentative Key Handover Date is required'});
      // The Email Recipients card (also on Form 4). A blank keeps what is stored:
      // Form 4 may have set it, and an old open page must not wipe it.
      const em=k=>String(d[k]||'').trim()||null;
      if(!isDraft&&!em('owner_email')&&!oldRow.owner_email)return res.status(400).json({error:'Owner email is required'});
      // Co-owner KYC (Aadhaar front/back, PAN, cancelled cheque) is taken on Form 5 only since
      // 18 Dec 2026; this page no longer sends it, and keep-if-null below leaves what is stored.

      // The deal's model (18 Dec 2026). A page that doesn't send one (opened before this
      // deploy) keeps what is stored. Brokerage has no token and no deposits, stored as ₹0
      // the way ₹0 deals always have been, so every app reading them sees a ₹0 deal; a
      // brokerage % (and whether it includes GST) instead; no rent in the Initial Period;
      // no PG answer; Maintenance and Electricity as chosen (Seller or OH). Its cheque is taken on
      // Form 5, so it is never written here (a resubmit must not wipe Form 5's).
      const model=['Brokerage','Existing'].includes(d.deal_model)?d.deal_model:(oldRow.deal_model||null);
      const brokerage=model==='Brokerage';
      const sent=k=>Object.prototype.hasOwnProperty.call(d,k);
      const brokPct=!brokerage?null:!sent('seller_brokerage_pct')?(oldRow.seller_brokerage_pct??null)
        :d.seller_brokerage_pct!=null&&d.seller_brokerage_pct!==''?parseFloat(d.seller_brokerage_pct):null;
      const brokGst=!brokerage?null:!sent('seller_brokerage_gst_inclusive')?(oldRow.seller_brokerage_gst_inclusive??null)
        :d.seller_brokerage_gst_inclusive===true||d.seller_brokerage_gst_inclusive==='true';
      if(!isDraft&&brokerage&&!(brokPct>0&&brokPct<=100))return res.status(400).json({error:'Enter the Brokerage %'});
      if(brokerage)Object.assign(d,{deal_token_amount:0,total_deposit:0,performance_guarantee:0,refundable_deposit:0,
        rent_payable_initial_period:'N/A',ama_pg_non_forfeitable:null});

      // A rejected token no longer goes back to Pending on a resubmit (22 Dec 2026): only
      // Send for approval (send-email below) does that, when the mail actually goes.
      const reopen=false;


      // Form 3 re-writes the unit's identity columns on every submit, so a field
      // that arrives blank BLANKS the stored value. That is how floor was lost:
      // it is TEXT holding 'Top'/'Ground' on 152 rows, was parseInt()'d to NaN,
      // and the null overwrote it — silently, because the form had shown the
      // value fine.
      //
      // keepIfBlank is the structural guard: for identity fields the form only
      // ever echoes back, an empty submit keeps what is already stored rather
      // than erasing it. These are never legitimately cleared here — clearing a
      // unit's floor or tower is an admin edit, not a token request.
      const keepIfBlank=(incoming,current)=>{
        const v=incoming==null?'':String(incoming).trim();
        return v===''?(current??null):incoming;
      };
      // floor is TEXT and legitimately holds 'Top', 'Ground', 'LG', 'Stilt' —
      // 152 live rows are non-numeric. It was parseInt()'d here, so any such
      // value became NaN -> null and this UPDATE silently wiped it. Never
      // coerce it; every other route stores it as typed.
      await pool.query(`UPDATE properties SET
        unit_no=$22,tower_no=$23,floor=$24,area_sqft=$25,demand_price=$26,
        token_requested_by=$1,deal_token_amount=$2,
        cheque_image_url=CASE WHEN $64::boolean THEN cheque_image_url ELSE $3 END,
        cheque_bank_name=CASE WHEN $64::boolean THEN cheque_bank_name ELSE $4 END,
        cheque_account_number=CASE WHEN $64::boolean THEN cheque_account_number ELSE $5 END,
        cheque_ifsc=CASE WHEN $64::boolean THEN cheque_ifsc ELSE $6 END,
        deal_model=COALESCE($65,deal_model),seller_brokerage_pct=$66,seller_brokerage_gst_inclusive=$67,
        registry_status=$7,occupancy_status=$8,key_handover_date=$9,
        guaranteed_sale_price=$10,performance_guarantee=$11,
        initial_period=$12,rent_payable_initial_period=$13,
        grace_period=$14,rent_payable_grace_period=$15,
        documents_available=$16,token_remarks=$17,token_is_draft=$18,
        has_loan=$41,
        token_remarks_printed=$20,co_owner=$21,co_owner_number=$27,
        owner_pan_url=$28,owner_aadhaar_front_url=$29,owner_aadhaar_back_url=$30,owner_property_doc_url=$31,
        total_deposit=$32,refundable_deposit=$33,
        ama_pg_non_forfeitable=$34,ama_beta_max_pct=$35,ama_beta_min_pct=$36,
        ama_maint_alignment=$37,ama_elec_alignment=$38,ama_special_terms=$39,
        ama_payment_structure=$40,
        agreed_brokerage=$42,total_brokerage_amount=$43,
        brokerage_ama_signed=$44,brokerage_ama_signed_amount=$45,brokerage_registry=$46,brokerage_registry_amount=$47,
        to_be_released_now=$48,incentive_visit=$49,incentive_owner_meeting=$50,total_cp_amount=$51,additional_brokerage=$52,
        owner_will_vacate=CASE WHEN $53::boolean THEN COALESCE($54,owner_will_vacate) ELSE NULL END,
        owner_email=COALESCE($55,owner_email),co_owner_email=COALESCE($56,co_owner_email),
        third_owner_email=COALESCE($57,third_owner_email),broker_email=COALESCE($58,broker_email),
        co_owner_aadhaar_front_url=COALESCE($59,co_owner_aadhaar_front_url),co_owner_aadhaar_back_url=COALESCE($60,co_owner_aadhaar_back_url),
        co_owner_pan_url=COALESCE($61,co_owner_pan_url),co_owner_cheque_url=COALESCE($62,co_owner_cheque_url),
        token_approval=CASE WHEN $63::boolean AND token_approval='not_approved' THEN NULL ELSE token_approval END,
        token_approval_by=CASE WHEN $63::boolean AND token_approval='not_approved' THEN NULL ELSE token_approval_by END,
        token_approval_at=CASE WHEN $63::boolean AND token_approval='not_approved' THEN NULL ELSE token_approval_at END,
        token_submitted_at=CASE WHEN $18=FALSE THEN NOW() ELSE token_submitted_at END,updated_at=NOW()
        WHERE uid=$19`,
        [d.token_requested_by||null,d.deal_token_amount!=null&&d.deal_token_amount!==''?parseFloat(d.deal_token_amount):null,
         d.cheque_image_url||null,d.cheque_bank_name||null,d.cheque_account_number||null,d.cheque_ifsc||null,
         d.registry_status||null,d.occupancy_status||null,d.key_handover_date||null,
         parseFloat(d.guaranteed_sale_price)||null,d.performance_guarantee!=null&&d.performance_guarantee!==''?parseFloat(d.performance_guarantee):null,
         parseInt(d.initial_period)||null,d.rent_payable_initial_period||null,
         parseInt(d.grace_period)||null,d.rent_payable_grace_period||null,
         d.documents_available||'[]',d.token_remarks||null,isDraft,d.uid,
         d.token_remarks_printed||null,d.co_owner||null,
         keepIfBlank(d.unit_no,oldRow.unit_no),keepIfBlank(d.tower_no,oldRow.tower_no),
         keepIfBlank(d.floor,oldRow.floor),
         parseFloat(d.area_sqft)||oldRow.area_sqft||null,parseFloat(d.demand_price)||oldRow.demand_price||null,
         d.co_owner_number||null,
         d.owner_pan_url||null,d.owner_aadhaar_front_url||null,d.owner_aadhaar_back_url||null,d.owner_property_doc_url||null,
         d.total_deposit!=null&&d.total_deposit!==''?parseFloat(d.total_deposit):null,d.refundable_deposit!=null&&d.refundable_deposit!==''?parseFloat(d.refundable_deposit):null,
         d.ama_pg_non_forfeitable||null,d.ama_beta_max_pct!=null&&d.ama_beta_max_pct!==''?parseFloat(d.ama_beta_max_pct):null,d.ama_beta_min_pct!=null&&d.ama_beta_min_pct!==''?parseFloat(d.ama_beta_min_pct):null,
         d.ama_maint_alignment||null,d.ama_elec_alignment||null,d.ama_special_terms||null,
         d.ama_payment_structure||null,
         d.has_loan||null,
         d.agreed_brokerage||null,d.total_brokerage_amount||null,
         d.brokerage_ama_signed||null,d.brokerage_ama_signed_amount||null,d.brokerage_registry||null,d.brokerage_registry_amount||null,
         d.to_be_released_now||null,d.incentive_visit||null,d.incentive_owner_meeting||null,d.total_cp_amount||null,d.additional_brokerage||null,
         ownerStaying,willVacate,
         em('owner_email'),em('co_owner_email'),em('third_owner_email'),em('broker_email'),
         // Co-owner KYC: Form 5 owns it now (an old open page may still send it). Keep-if-null,
         // so a file added on Form 5, in the CRM or the Seller App is never wiped by a resubmit.
         d.co_owner_aadhaar_front_url||null,d.co_owner_aadhaar_back_url||null,
         d.co_owner_pan_url||null,d.co_owner_cheque_url||null,reopen,
         brokerage,model,brokPct,brokGst]);
      res.json({success:true,uid:d.uid,draft:isDraft});
      pool.query('SELECT * FROM properties WHERE uid=$1',[d.uid]).then(({rows:nu})=>
        logger.logFormSubmit(d.uid,'token_request_submitted',3,req.user?.email,req.user?.name,{isDraft,wasSubmitted,oldRow,newRow:nu[0]})).catch(()=>{});
    }catch(e){console.error('TokenReq:',e);res.status(500).json({error:e.message})}
  });
  // Update owner name (CP → Owner correction)
  router.post('/update-owner/:uid',async(req,res)=>{
    try{
      const{first_name,last_name,owner_broker_name,contact_no,cp_name,cp_phone}=req.body;
      if(!owner_broker_name)return res.status(400).json({error:'Name required'});
      const{rows:old}=await pool.query('SELECT owner_broker_name,contact_no,cp_name,cp_phone FROM properties WHERE uid=$1',[req.params.uid]);
      await pool.query('UPDATE properties SET first_name=$1,last_name=$2,owner_broker_name=$3,contact_no=COALESCE($4,contact_no),cp_name=COALESCE($5,cp_name),cp_phone=COALESCE($6,cp_phone),updated_at=NOW() WHERE uid=$7',
        [first_name||null,last_name||null,owner_broker_name,contact_no||null,cp_name||null,cp_phone||null,req.params.uid]);
      res.json({success:true});
      if(old.length){
        const changes={};
        if(old[0].owner_broker_name!==owner_broker_name)changes.owner_broker_name={old:old[0].owner_broker_name,new:owner_broker_name};
        if(contact_no&&old[0].contact_no!==contact_no)changes.contact_no={old:old[0].contact_no,new:contact_no};
        if(cp_name&&old[0].cp_name!==cp_name)changes.cp_name={old:old[0].cp_name,new:cp_name};
        if(Object.keys(changes).length)logger.log(req.params.uid,'broker/cp change','pre-email change',req.user?.email,req.user?.name,{changes}).catch(()=>{});
      }
    }catch(e){console.error('UpdateOwner:',e);res.status(500).json({error:e.message})}
  });

  // Persist the co-owner captured in the "Confirm Owner Name" popup.
  //
  // That popup copied the name/phone into the hidden d_coowner inputs and went
  // straight to the email preview WITHOUT submitting the form, so the co-owner
  // reached the token-request mail but never the database — the column stayed
  // NULL and the Form-4 deal-terms mail had nothing to show. (OHNC1985, 18 Sep
  // 2026: co-owner in the mail, co_owner NULL in the row, and no log entry
  // because nothing ever wrote it.)
  router.post('/update-co-owner/:uid',async(req,res)=>{
    try{
      const{co_owner,co_owner_number}=req.body;
      const name=(co_owner||'').trim();
      if(!name)return res.status(400).json({error:'Co-owner name required'});
      const phone=(co_owner_number||'').trim()||null;
      const{rows:old}=await pool.query(
        'SELECT co_owner,co_owner_number FROM properties WHERE uid=$1',[req.params.uid]);
      if(!old.length)return res.status(404).json({error:'UID not found'});
      await pool.query(
        'UPDATE properties SET co_owner=$1,co_owner_number=COALESCE($2,co_owner_number),'
        +'updated_at=NOW() WHERE uid=$3',[name,phone,req.params.uid]);
      res.json({success:true});
      const changes={};
      if(old[0].co_owner!==name)changes.co_owner={old:old[0].co_owner,new:name};
      if(phone&&old[0].co_owner_number!==phone)
        changes.co_owner_number={old:old[0].co_owner_number,new:phone};
      if(Object.keys(changes).length)
        logger.log(req.params.uid,'co-owner change','pre-email change',
                   req.user?.email,req.user?.name,{changes}).catch(()=>{});
    }catch(e){console.error('UpdateCoOwner:',e);res.status(500).json({error:e.message})}
  });

  router.get('/pdf/:uid',async(req,res)=>{
    try{const{rows}=await pool.query('SELECT * FROM properties WHERE uid=$1',[req.params.uid]);
      if(!rows.length)return res.status(404).json({error:'Not found'});
      const html=generateReceiptHTML(rows[0],'deal');
      res.setHeader('Content-Type','text/html');
      res.setHeader('Cache-Control','no-store, no-cache, must-revalidate');
      res.setHeader('Pragma','no-cache');
      res.send(html);
    }catch(e){console.error('TokenReqPDF:',e);res.status(500).json({error:'PDF failed'})}
  });
  router.post('/send-email/:uid',async(req,res)=>{
    try{
      const userId=req.user?.id;
      if(!userId)return res.status(401).json({error:'Not authenticated'});
      const{rows:uRows}=await pool.query('SELECT email,google_access_token,google_refresh_token FROM users WHERE id=$1',[userId]);
      if(!uRows.length)return res.status(401).json({error:'User not found'});
      const user=uRows[0];
      if(!user.google_access_token&&!user.google_refresh_token){
        return res.status(400).json({error:'Gmail not authorized. Please log out and log in again to grant email permission.'});
      }
      const{rows:pRows}=await pool.query('SELECT * FROM properties WHERE uid=$1',[req.params.uid]);
      if(!pRows.length)return res.status(404).json({error:'Property not found'});
      const p=pRows[0];
      if(!p.token_submitted_at)return res.status(400).json({error:'Token request must be submitted first'});
      // The cancelled cheque is how accounts verifies the account the token is
      // paid into, and the mail is what carries it to them. Sending without it
      // means a resubmission that adds the cheque later never reaches anyone —
      // exactly what happened to OHGC1805 (mailed 21 Sep, cheque added 23 Sep).
      // A ZERO token has no cheque by design (the form clears those fields), so
      // it is exempt.
      const tokenAmt=parseFloat(String(p.deal_token_amount??'').replace(/,/g,''));
      // A Brokerage-model deal is always ₹0 and its cheque comes on Form 5.
      const zeroToken=(Number.isFinite(tokenAmt)&&tokenAmt===0)||p.deal_model==='Brokerage';
      if(!zeroToken&&!String(p.cheque_image_url||'').trim()){
        return res.status(400).json({error:'Upload the cancelled cheque before sending this email.'});
      }
      if(p.token_request_email_sent===true&&!(req.body&&req.body.force))return res.status(409).json({error:'Email Sent Already',alreadySent:true});
      const baseUrl=process.env.APP_URL||'';
      const pdfHtml=generateReceiptHTML(p,'deal',baseUrl);
      const result=await sendTokenRequestEmail({
        accessToken:user.google_access_token,refreshToken:user.google_refresh_token,
        fromEmail:user.email,property:p,pdfHtml
      });
      // Store the Gmail thread id + the RFC822 Message-ID header (<...@mail.gmail.com>)
      // for the separate transaction-management process — NOT Gmail's internal message
      // id. The CRM replies INTO this thread when Accounts sends the token-PAYMENT
      // confirmation, so this pair must name the mail the recipients are actually
      // reading.
      //
      // This used to COALESCE the other way round, keeping the FIRST send's ids forever.
      // That was wrong on a resend: reaching this line at all requires `force` (the 409
      // above), so a resend is always deliberate — the sender is superseding a mail that
      // was incorrect, and the new mail is the live thread. Keeping the old pointer made
      // Accounts' payment confirmation land in the superseded thread, under figures the
      // POC had already been told to ignore. Seen on OHGHC1816 (resent 28 Sep 16:01,
      // pointer still naming the 13:21 mail) and 18 other properties.
      //
      // Both ids are written together or not at all, so the pair always belongs to the
      // same message — which is what the original COALESCE was really protecting. They
      // are only overwritten when this send actually produced them, so a send that
      // returns no ids cannot blank a good pointer.
      // Sent for approval again after a rejection on the Supply Tracker: back to Pending for a
      // fresh decision (22 Dec 2026; it used to happen on any resubmit). Only while the token
      // isn't paid; an approved one stands. The rejection's remark stays in the tracker's Notes.
      const reopen=p.token_approval==='not_approved'&&!(await tokenPaid(p));
      await pool.query(`UPDATE properties SET token_request_email_sent=TRUE,
        txn_mgmt_thread_id=COALESCE($2,txn_mgmt_thread_id),
        txn_mgmt_message_id=COALESCE($3,txn_mgmt_message_id),
        token_approval=CASE WHEN $4::boolean THEN NULL ELSE token_approval END,
        token_approval_by=CASE WHEN $4::boolean THEN NULL ELSE token_approval_by END,
        token_approval_at=CASE WHEN $4::boolean THEN NULL ELSE token_approval_at END,
        updated_at=NOW() WHERE uid=$1`,[req.params.uid,result.threadId||null,result.rfc822MsgId||null,reopen]);
      if(reopen)logger.log(req.params.uid,'token_approval_reopened','token_approval',req.user?.email,req.user?.name,
        {field:'token_approval',old:'not_approved',new:'',why:'Sent for approval again',rejected_by:p.token_approval_by,rejected_at:p.token_approval_at}).catch(()=>{});
      console.log(`Email sent for ${req.params.uid} by ${user.email} — gmailId: ${result.messageId} | rfc822: ${result.rfc822MsgId} | threadId: ${result.threadId}`);
      res.json({success:true,messageId:result.messageId});
      notifyTokenRequest(p,{email:req.user?.email,name:req.user?.name}).catch(e=>console.error('WA token notify error:',e));
    }catch(e){
      console.error('SendEmail:',e);
      if(e.message?.includes('invalid_grant')||e.message?.includes('Token has been expired')||e.code===401){
        return res.status(401).json({error:'Gmail token expired. Please log out and log in again.'});
      }
      res.status(500).json({error:e.message||'Failed to send email'});
    }
  });
  return router;
};