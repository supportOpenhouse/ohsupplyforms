const express=require('express'),router=express.Router();
const logger=require('../utils/logger');
const{visibilityFilter}=require('../utils/visibility');

// Form 5: Co-owner & Loan Details. Until 17 Dec 2026 it was the AMA request: saving it set
// ama_submitted_at, which is what every app reads as "AMA Req". The CRM sets that now, when
// the deal reads AMA Pending there (Transaction-Management-Dashboard backend/app/amareq.py),
// so nothing here may touch it. Mutation moved to the CRM too, still in ama_prop_docs.mutation.
// The loan's papers (sanction letter, statement of accounts, LOD) are uploaded on the CRM's
// Loan & Legal card only, so they aren't written here either.
const CO_DOCS=['co_owner_aadhaar_front_url','co_owner_aadhaar_back_url','co_owner_pan_url','co_owner_cheque_url'];
const LOAN=['loan_applicant_name','loan_co_applicant_name','bank_name_loan','loan_account_number','outstanding_loan','loan_pay_willingness'];
// Brokerage-model deals (Form 3, 18 Dec 2026) give their cancelled cheque here, not on
// Form 3: same cheque_* columns Form 3 writes, so the CRM and every other reader find it
// where they always have. The CRM's Deal Terms copied the (then empty) cheque into the
// deal_bank_* payee columns that rent and bank statements read, so an empty one is filled
// from it here; one already set (Accounts may have corrected it) is left alone.
const CHEQUE=['cheque_bank_name','cheque_account_number','cheque_ifsc'];
const hasCoOwner=p=>!!String(p.co_owner||'').trim(),hasLoan=p=>p.has_loan==='Yes',isBrokerage=p=>p.deal_model==='Brokerage';

module.exports=function(pool){
  router.get('/prefill/:uid',async(req,res)=>{
    try{const{rows}=await pool.query('SELECT * FROM properties WHERE uid=$1',[req.params.uid]);
      if(!rows.length)return res.status(404).json({error:'UID not found'});
      const p=rows[0];if(!p.token_deal_submitted_at)return res.status(400).json({error:'Deal Terms has not been sent from the CRM yet'});
      res.json(p)}catch(e){res.status(500).json({error:e.message})}
  });
  router.get('/uids',async(req,res)=>{
    try{const vis=visibilityFilter(req.user);const{rows}=await pool.query(`SELECT uid,city,society_name,unit_no,tower_no,owner_broker_name,token_deal_submitted_at,
        ((COALESCE(TRIM(co_owner),'')<>'' OR has_loan='Yes' OR deal_model='Brokerage')
         AND (COALESCE(TRIM(co_owner),'')='' OR num_nonnulls(${CO_DOCS.join(',')})=${CO_DOCS.length})
         AND (has_loan IS DISTINCT FROM 'Yes' OR loan_account_number IS NOT NULL)
         AND (deal_model IS DISTINCT FROM 'Brokerage' OR COALESCE(TRIM(cheque_account_number),'')<>'')) AS filled
      FROM properties WHERE token_deal_submitted_at IS NOT NULL AND is_dead IS NOT TRUE AND is_token_refunded IS NOT TRUE AND replicated IS NOT TRUE${vis.clause} ORDER BY updated_at DESC`,vis.params);res.json(rows)}catch(e){res.status(500).json({error:e.message})}
  });
  router.post('/submit',async(req,res)=>{
    try{
      const d=req.body;const{rows}=await pool.query('SELECT * FROM properties WHERE uid=$1',[d.uid]);
      if(!rows.length)return res.status(404).json({error:'UID not found'});
      const oldRow=rows[0];
      if(!hasCoOwner(oldRow)&&!hasLoan(oldRow)&&!isBrokerage(oldRow))return res.status(400).json({error:'This property has no co-owner and no loan, so there is nothing to save'});
      const chequeIn=isBrokerage(oldRow)&&CHEQUE.some(c=>String(d[c]||'').trim());
      if(chequeIn&&!CHEQUE.every(c=>String(d[c]||'').trim()))return res.status(400).json({error:'Enter the bank A/C number, bank name and IFSC from the cancelled cheque'});
      const sets=[],vals=[d.uid];
      // Co-owner papers: a blank never removes one already on file (as Form 3).
      if(hasCoOwner(oldRow))for(const c of CO_DOCS){vals.push(d[c]||null);sets.push(`${c}=COALESCE($${vals.length},${c})`)}
      // Loan: the page requires the account number, so without one it was opened before the loan
      // was entered in Form 3, and has nothing to say about it.
      if(hasLoan(oldRow)&&d.loan_account_number)for(const c of LOAN){
        vals.push(c==='outstanding_loan'?(d[c]!=null&&d[c]!==''?parseFloat(d[c]):null):(d[c]||null));sets.push(`${c}=$${vals.length}`)}
      if(chequeIn){
        vals.push(d.cheque_image_url||null);sets.push(`cheque_image_url=COALESCE($${vals.length},cheque_image_url)`);
        const at={};
        for(const c of CHEQUE){vals.push(String(d[c]).trim());at[c]=vals.length;sets.push(`${c}=$${vals.length}`)}
        sets.push(`deal_bank_name=COALESCE(deal_bank_name,$${at.cheque_bank_name})`,
          `deal_bank_account_number=COALESCE(deal_bank_account_number,$${at.cheque_account_number})`,
          `deal_ifsc_code=COALESCE(deal_ifsc_code,$${at.cheque_ifsc})`);
      }
      if(!sets.length)return res.status(409).json({error:'The loan was added after this page was opened. Load the property again'});
      const wasSubmitted=[...CO_DOCS,...LOAN,...(isBrokerage(oldRow)?CHEQUE:[])].some(c=>oldRow[c]!=null&&oldRow[c]!=='');
      const{rows:saved}=await pool.query(`UPDATE properties SET ${sets.join(',')},updated_at=NOW() WHERE uid=$1 RETURNING *`,vals);
      res.json({success:true,uid:d.uid});
      logger.logFormSubmit(d.uid,'co_owner_loan_submitted',5,req.user?.email,req.user?.name,{wasSubmitted,oldRow,newRow:saved[0]}).catch(()=>{});
    }catch(e){console.error('Co-owner & loan:',e);res.status(500).json({error:e.message})}
  });

  return router;
};