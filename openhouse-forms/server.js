require('dotenv').config();

// ── Fix ERR_STREAM_PREMATURE_CLOSE on Google API calls ────────────────────────────
// Node 19+ defaults the global HTTP(S) agent to keepAlive:true. Reused keep-alive
// sockets to Google (oauth2.googleapis.com token refresh AND gmail.googleapis.com) get
// closed mid-request by Google's LB → "Invalid response body … Premature close". This
// runs BEFORE any module makes a request, forcing a fresh socket per request app-wide
// (covers google-auth's internal token-refresh transport, which per-request options
// can't reach). Slightly less connection reuse; far more reliable.
const http = require('http');
const https = require('https');
http.globalAgent = new http.Agent({ keepAlive: false });
https.globalAgent = new https.Agent({ keepAlive: false });

const express = require('express');
const cors = require('cors');
const path = require('path');
const session = require('express-session');
const PgSession = require('connect-pg-simple')(session);
const passport = require('passport');
const GoogleStrategy = require('passport-google-oauth20').Strategy;
const pool = require('./db/pool');
const { MIGRATION_SQL, COMPAT_SQL, LOGS_TABLE_SQL, WA_INTERAKT_TABLE_SQL } = require('./db/migrate');
const { SOCIETIES } = require('./db/seed');
const { isAuthenticated, hasFormAccess, isAdmin, hasAdminPanelAccess } = require('./middleware/auth');
const { visibilityFilter } = require('./utils/visibility');
const { annotateSocietyCategory } = require('./utils/society-category');

const app = express();
const PORT = process.env.PORT || 3000;
// KYC uploads arrive as base64 JSON (a 10 MB file is ~13.4 MB encoded), so that one
// route gets a bigger limit; express.json skips a body that is already parsed.
const KYC_UPLOAD_PATH='/api/kyc/upload';
app.use(cors()); app.use((req,res,next)=>req.path===KYC_UPLOAD_PATH?express.json({limit:'15mb'})(req,res,next):next());
app.use(express.json({limit:'10mb'})); app.use(express.urlencoded({extended:true}));

// KYC documents in the private bucket (utils/kycstore.js). Two hooks so every route is
// covered without touching each one:
//  - in: a KYC column arriving as a signed URL we minted (a form echoing back the
//    preview it was shown) is stored as its gs:// reference, never an expiring URL;
//  - out: a gs:// reference in any JSON response becomes a short-lived signed URL.
//    If it can't be signed (bucket env unset) the reference itself goes out, so a
//    form that saves it back keeps it rather than blanking the column.
const kycstore=require('./utils/kycstore');
app.use((req,res,next)=>{
  if(req.body&&typeof req.body==='object')req.body=kycstore.mapKycFields(req.body,kycstore.toRef);
  const json=res.json.bind(res);
  res.json=body=>json(kycstore.mapKycFields(body,v=>kycstore.resolve(v)??v));
  next();
});

app.set('trust proxy', 1);
app.use(session({
  store: new PgSession({ pool, tableName: 'session', createTableIfMissing: true }),
  secret: process.env.SESSION_SECRET || 'openhouse-secret-change-me',
  resave: false, saveUninitialized: false,
  cookie: { secure: process.env.NODE_ENV === 'production' || process.env.APP_URL?.startsWith('https'), maxAge: 7 * 24 * 60 * 60 * 1000, sameSite: 'lax' }
}));

app.use(passport.initialize());
app.use(passport.session());

passport.serializeUser((user, done) => done(null, user.id));
passport.deserializeUser(async (id, done) => {
  try { const { rows } = await pool.query('SELECT * FROM users WHERE id=$1', [id]); done(null, rows[0] || null); }
  catch (e) { done(e, null); }
});

if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
  const callbackURL = (process.env.APP_URL || `http://localhost:${PORT}`) + '/auth/google/callback';
  passport.use(new GoogleStrategy({
    clientID: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET, callbackURL
  }, async (accessToken, refreshToken, profile, done) => {
    try {
      const email = (profile.emails && profile.emails[0] && profile.emails[0].value || '').toLowerCase();
      if (!email) return done(null, false);
      const { rows } = await pool.query('SELECT * FROM users WHERE LOWER(email)=$1 AND is_active=TRUE', [email]);
      if (!rows.length) return done(null, false);
      const updates = []; const vals = []; let idx = 1;
      if (!rows[0].name && profile.displayName) { updates.push(`name=$${idx++}`); vals.push(profile.displayName); }
      if (accessToken) { updates.push(`google_access_token=$${idx++}`); vals.push(accessToken); }
      if (refreshToken) { updates.push(`google_refresh_token=$${idx++}`); vals.push(refreshToken); }
      if (updates.length) {
        vals.push(rows[0].id);
        await pool.query(`UPDATE users SET ${updates.join(',')} WHERE id=$${idx}`, vals);
        if (accessToken) rows[0].google_access_token = accessToken;
        if (refreshToken) rows[0].google_refresh_token = refreshToken;
        if (!rows[0].name && profile.displayName) rows[0].name = profile.displayName;
      }
      return done(null, rows[0]);
    } catch (e) { return done(e, null); }
  }));
}

app.use('/css', express.static(path.join(__dirname, 'public/css')));
app.use('/js', express.static(path.join(__dirname, 'public/js')));
app.use('/images', express.static(path.join(__dirname, 'public/images')));

app.use('/auth', require('./routes/auth')(pool));
app.get('/login', (_, r) => r.sendFile(path.join(__dirname, 'public/login.html')));

app.use('/api/config', isAuthenticated, require('./routes/config')(pool));
app.use('/api/schedule', isAuthenticated, hasFormAccess, require('./routes/schedule')(pool));
app.use('/api/visit', isAuthenticated, hasFormAccess, require('./routes/visit')(pool));
app.use('/api/token-request', isAuthenticated, hasFormAccess, require('./routes/token-request')(pool));
app.use('/api/token-deal', isAuthenticated, hasFormAccess, require('./routes/token-deal')(pool));
app.use('/api/ama-details', isAuthenticated, hasFormAccess, require('./routes/ama-details')(pool));
app.use('/api/pending-request', isAuthenticated, hasFormAccess, require('./routes/pending-request')(pool));
app.use('/api/final', isAuthenticated, hasFormAccess, require('./routes/final')(pool));
app.use('/api/listing', isAuthenticated, hasFormAccess, require('./routes/listing')(pool));
app.use('/api/cp-bill', isAuthenticated, hasFormAccess, require('./routes/cp-bill')(pool));
app.use('/api/ocr', isAuthenticated, require('./routes/ocr')());

// Upload one KYC document (owner / co-owner / CP) to the private bucket.
// Body (JSON): { uid, role: owner|co_owner|cp, doc_key, filename, content_type, data: <base64> }
// → 201 { ref: "gs://bucket/object", url: <signed URL for the preview> }. The form stores
// `ref` as the field value; on save the column holds the reference.
const KYC_TYPES=new Set(['image/jpeg','image/jpg','image/png','image/webp','image/heic','image/heif','application/pdf']);
app.post(KYC_UPLOAD_PATH, isAuthenticated, async(req,res)=>{
  try{
    if(!kycstore.configured())return res.status(503).json({error:'Document storage is not configured on this server (OPENHOUSE_TMD_SELLER_KYC_JSON). Please tell the admin.'});
    const{uid,role,doc_key,filename,content_type,data}=req.body||{};
    if(!uid||!doc_key||!['owner','co_owner','cp'].includes(role))return res.status(400).json({error:'uid, role (owner|co_owner|cp) and doc_key are required'});
    const ctype=String(content_type||'').toLowerCase();
    if(!KYC_TYPES.has(ctype))return res.status(415).json({error:'Only JPG, PNG, WEBP, HEIC or PDF'});
    const buf=Buffer.from(String(data||''),'base64');
    if(!buf.length)return res.status(400).json({error:'Empty file'});
    if(buf.length>10*1024*1024)return res.status(413).json({error:'File exceeds 10MB'});
    const{rows}=await pool.query('SELECT 1 FROM properties WHERE uid=$1',[uid]);
    if(!rows.length)return res.status(404).json({error:'UID not found'});
    const name=kycstore.objectName(uid,role,doc_key,filename);
    await kycstore.upload(name,buf,ctype);
    res.status(201).json({ref:kycstore.refFor(name),url:kycstore.signedUrl(name)});
  }catch(e){console.error('KYC upload:',e.message);res.status(e.status||500).json({error:e.message})}
});
// External integrations — uses X-Internal-Key header auth, NO session auth
app.use('/api/external', require('./routes/external')(pool));

app.get('/api/properties', isAuthenticated, hasAdminPanelAccess, async(req,res)=>{
  try{const vis=visibilityFilter(req.user);const{rows}=await pool.query(`SELECT uid,lead_id,city,locality,society_name,unit_no,tower_no,configuration,owner_broker_name,first_name,last_name,contact_no,
    assigned_by,field_exec,token_requested_by,is_dead,is_token_refunded,replicated,replicated_from,schedule_date,schedule_time,
    schedule_submitted_at,visit_submitted_at,token_submitted_at,token_is_draft,token_deal_submitted_at,ama_submitted_at,pending_request_submitted_at,final_submitted_at,cp_bill_submitted_at,listing_submitted_at,created_at
    FROM properties WHERE TRUE${vis.clause} ORDER BY created_at DESC`,vis.params);res.json(await annotateSocietyCategory(pool,rows))}catch(e){console.error('Properties list error:',e.message);res.status(500).json({error:e.message})}
});

// Add-Society validation rules — the single source of truth. The admin modal fetches these
// via /api/admin/society-options and validates with the same numbers before posting.
// NCR box covers Gurgaon/Manesar/Sohna/Bhiwadi, Delhi, Faridabad, Noida/Greater Noida/Yamuna Expy,
// Ghaziabad/Wave City, Meerut, Sonipat, Neemrana. Widen here if a legit society falls outside.
const NCR_BOUNDS={latMin:27.8,latMax:29.2,lngMin:76.3,lngMax:78.0};
const SOCIETY_MIN_YEAR=1950;
// Possession must already have happened — no future years. Evaluated per request.
const societyGeoRules=()=>({minYear:SOCIETY_MIN_YEAR,maxYear:new Date().getFullYear(),...NCR_BOUNDS});

// ── Societies master: distinct values for the "Add Society" dropdowns ──
app.get('/api/admin/society-options', isAuthenticated, isAdmin, async(_,res)=>{
  try{
    const{rows}=await pool.query(`SELECT
      ARRAY(SELECT DISTINCT city FROM master_societies WHERE city IS NOT NULL AND city<>'' ORDER BY city) AS cities,
      ARRAY(SELECT DISTINCT locality FROM master_societies WHERE locality IS NOT NULL AND locality<>'' ORDER BY locality) AS localities,
      ARRAY(SELECT DISTINCT micro_market FROM master_societies WHERE micro_market IS NOT NULL AND micro_market<>'' ORDER BY micro_market) AS micro_markets`);
    res.json({...(rows[0]||{cities:[],localities:[],micro_markets:[]}),rules:societyGeoRules()});
  }catch(e){console.error('Society options error:',e.message);res.status(500).json({error:e.message})}
});

// ── Societies master: add a new society (admin only) ──
app.post('/api/admin/society', isAuthenticated, isAdmin, async(req,res)=>{
  try{
    const city=(req.body.city||'').trim();
    const locality=(req.body.locality||'').trim();
    const society_name=(req.body.society_name||'').trim();
    // "same as locality" is resolved on the client, but re-apply here so the API is safe on its own
    const micro_market=(req.body.micro_market||'').trim()||locality;
    if(!city||!locality||!society_name)return res.status(400).json({error:'City, Locality and Society Name are all required'});

    // Possession year + coordinates are required for every new society.
    // Blank is rejected before Number(), since Number('') is 0, not NaN.
    const num=v=>{const t=String(v??'').trim();return t===''?NaN:Number(t)};
    const possession_year=num(req.body.possession_year);
    const latitude=num(req.body.latitude);
    const longitude=num(req.body.longitude);
    const B=societyGeoRules();
    if(!Number.isInteger(possession_year)||possession_year<B.minYear||possession_year>B.maxYear)
      return res.status(400).json({error:`Year of Possession must be a year between ${B.minYear} and ${B.maxYear}`});
    // Coordinates must fall inside the NCR box. Catches swapped lat/lng and typos.
    const latOk=Number.isFinite(latitude)&&latitude>=B.latMin&&latitude<=B.latMax;
    const lngOk=Number.isFinite(longitude)&&longitude>=B.lngMin&&longitude<=B.lngMax;
    if(!latOk||!lngOk){
      const swapped=longitude>=B.latMin&&longitude<=B.latMax&&latitude>=B.lngMin&&latitude<=B.lngMax;
      if(swapped)return res.status(400).json({error:'Latitude and Longitude look swapped — latitude is ~28, longitude is ~77 in NCR'});
      if(!latOk)return res.status(400).json({error:`Latitude must be within NCR (${B.latMin} to ${B.latMax}), e.g. 28.4595`});
      return res.status(400).json({error:`Longitude must be within NCR (${B.lngMin} to ${B.lngMax}), e.g. 77.0266`});
    }

    const{rows:dupe}=await pool.query(
      `SELECT id FROM master_societies WHERE LOWER(city)=LOWER($1) AND LOWER(locality)=LOWER($2) AND LOWER(society_name)=LOWER($3)`,
      [city,locality,society_name]);
    if(dupe.length)return res.status(409).json({error:`"${society_name}" already exists in ${locality}, ${city}`});

    const{rows}=await pool.query(
      `INSERT INTO master_societies(city,locality,society_name,micro_market,possession_year,latitude,longitude)
       VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [city,locality,society_name,micro_market,possession_year,latitude,longitude]);
    res.json({success:true,id:rows[0].id,city,locality,society_name,micro_market,possession_year,latitude,longitude});
    require('./utils/logger').log(null,'society_added','master_data',req.user?.email,req.user?.name,
      {city,locality,society_name,micro_market,possession_year,latitude,longitude}).catch(()=>{});
  }catch(e){console.error('Add society error:',e.message);res.status(500).json({error:e.message})}
});

app.get('/api/admin/property/:uid', isAuthenticated, isAdmin, async(req,res)=>{
  try{const{rows}=await pool.query('SELECT * FROM properties WHERE uid=$1',[req.params.uid]);
    if(!rows.length)return res.status(404).json({error:'Not found'});res.json((await annotateSocietyCategory(pool,rows))[0])}catch(e){console.error('Property detail error:',e.message);res.status(500).json({error:e.message})}
});

// Fields an admin may edit (and that get copied on replicate). Module-scoped so both handlers share it.
const ADMIN_EDITABLE=new Set(['city','locality','society_name','unit_no','tower_no','floor','area_sqft','configuration',
      'demand_price','source','owner_broker_name','first_name','last_name','contact_no','assigned_by','field_exec',
      'schedule_date','schedule_time','co_owner','co_owner_number','lead_id',
      'extra_area','bathrooms','balconies','gas_pipeline','parking','furnishing','furnishing_details',
      'total_lifts','total_floors_tower','total_flats_floor','exit_facing','video_link','visit_remarks',
      'deal_model','seller_brokerage_pct','seller_brokerage_gst_inclusive',
      'token_requested_by','registry_status','occupancy_status','key_handover_date','owner_will_vacate',
      'guaranteed_sale_price','performance_guarantee','total_deposit','refundable_deposit',
      'initial_period','rent_payable_initial_period',
      'grace_period','rent_payable_grace_period','outstanding_loan','bank_name_loan','loan_account_number',
      'loan_pay_willingness','has_loan','loan_applicant_name','loan_co_applicant_name','token_remarks','token_remarks_printed',
      'cheque_bank_name','cheque_account_number','cheque_ifsc',
      'owner_pan_url','owner_aadhaar_front_url','owner_aadhaar_back_url','owner_property_doc_url',
      'deal_token_amount','deal_bank_name','deal_bank_account_number','deal_ifsc_code','deal_transfer_date','deal_neft_reference','owner_email','co_owner_email','third_owner_email','broker_email',
      'ama_sanction_url','ama_soa_url','ama_lod_url','ama_pg_non_forfeitable','ama_beta_max_pct','ama_beta_min_pct','ama_payment_structure',
      'ama_maint_alignment','ama_elec_alignment','ama_special_terms','ama_prop_docs','docs_verification_mode',
      'ama_date','signed_ama_url','co_owner_aadhaar_front_url','co_owner_aadhaar_back_url','co_owner_pan_url','co_owner_cheque_url',
      'remaining_amount',
      'cp_code','cp_name','cp_phone','cp_firm','cp_email','deal_type','oh_acquired_model','agreed_brokerage',
      'deal_value','total_brokerage_amount','brokerage_ama_signed','brokerage_ama_signed_amount','brokerage_registry','brokerage_registry_amount','additional_brokerage','to_be_released_now','incentive_visit','incentive_owner_meeting','total_cp_amount',
      'cp_pan_card_url','cp_aadhaar_front_url','cp_aadhaar_back_url','cp_cancelled_cheque_url','cp_ama_signed_url','cp_gst_invoice_url','cp_coi_url','gst_applicable','cp_bill_remarks',
      'super_area','carpet_area','seller_residential_status','sellers_available_on_registry',
      'listing_asking_price',
      'society_age_years','total_units','maintenance_charges','society_move_in_charges','electricity_charges',
      'water_supply','dg_charges','alpha_beta','beta_pct','loan_status','seller_location','club_facility',
      'circle_rate','parking_number','is_dead','is_token_refunded',
      'token_request_email_sent','token_deal_email_sent','pending_request_email_sent','cp_bill_email_sent','final_email_sent']);

// Admin: Update any property fields
app.post('/api/admin/property/:uid', isAuthenticated, isAdmin, async(req,res)=>{
  try{
    const{rows}=await pool.query('SELECT * FROM properties WHERE uid=$1',[req.params.uid]);
    if(!rows.length)return res.status(404).json({error:'UID not found'});
    const oldProp=rows[0];
    const d=req.body;delete d.uid;delete d.created_at;delete d.updated_at;

    // Compared as strings: the checkbox posts 'false'/'true', not booleans.
    const wantsDead=Object.prototype.hasOwnProperty.call(d,'is_dead')
      ? !(d.is_dead===false||d.is_dead==='false'||d.is_dead===''||d.is_dead==null)
      : null;
    const wantsRefunded=Object.prototype.hasOwnProperty.call(d,'is_token_refunded')
      ? !(d.is_token_refunded===false||d.is_token_refunded==='false'||d.is_token_refunded===''||d.is_token_refunded==null)
      : null;

    // A cancellation is final — nobody un-cancels, super admins included. The way
    // back is Replicate (see utils/no-uncancel.js). Judged on the row as it is NOW.
    if((oldProp.is_dead===true&&wantsDead===false)
      ||(oldProp.is_token_refunded===true&&wantsRefunded===false)){
      const{UNCANCEL_LOCK_MSG}=require('./utils/no-uncancel');
      return res.status(409).json({error:UNCANCEL_LOCK_MSG,uncancel_locked:true});
    }

    // No cancelling once the AMA is signed — super admins included. Judged on the
    // row as it is NOW (oldProp), so the same request cannot clear the AMA date and
    // cancel in one go. Only a flip TO cancelled is refused: the form posts every
    // checkbox on every save, so an unchanged false passes through.
    const cancelling=(wantsDead===true&&oldProp.is_dead!==true)
      ||(wantsRefunded===true&&oldProp.is_token_refunded!==true);
    if(cancelling){
      const{amaSigned,AMA_LOCK_MSG}=require('./utils/ama-lock');
      if(amaSigned(oldProp))return res.status(409).json({error:AMA_LOCK_MSG,ama_locked:true});
    }
    // Every cancellation carries a reason, stored as "<type> : <text>".
    let cancelReason=null;
    if(cancelling){
      const reason=String(d.cancel_reason||'').trim();
      if(!reason)return res.status(400).json({error:'Cancel reason is required'});
      const type=(wantsRefunded===true&&oldProp.is_token_refunded!==true)?'Cancelled Post Token':'Cancelled';
      cancelReason=`${type} : ${reason}`;
    }
    delete d.cancel_reason;

    const allowed=ADMIN_EDITABLE;
    const sets=[];const vals=[];let i=1;
    const changes={};
    for(const[k,v]of Object.entries(d)){
      if(!allowed.has(k))continue;
      const newVal=v===''?null:v;
      const oldStr=oldProp[k]!=null?String(oldProp[k]):null;
      const newStr=newVal!=null?String(newVal):null;
      if(oldStr!==newStr)changes[k]={old:oldProp[k],new:newVal};
      sets.push(`${k}=$${i}`);vals.push(newVal);i++;
    }
    if(cancelReason){sets.push(`cancel_reason=$${i}`);vals.push(cancelReason);i++;changes.cancel_reason={old:oldProp.cancel_reason,new:cancelReason}}
    if(!sets.length)return res.status(400).json({error:'No valid fields to update'});
    sets.push(`updated_at=NOW()`);
    vals.push(req.params.uid);
    // No overlapping visits for the RM (utils/slot-guard). Checked only when this save MOVES
    // the visit (RM / date / time changed) and it stays live: cancelling one of an overlapping
    // pair must stay possible, and unrelated edits on a legacy-overlapping row aren't blocked.
    const{dateStr}=require('./utils/visit-history');
    const after=k=>Object.prototype.hasOwnProperty.call(d,k)?(d[k]===''?null:d[k]):oldProp[k];
    const moved=String(after('field_exec')??'').trim().toLowerCase()!==String(oldProp.field_exec??'').trim().toLowerCase()
      ||dateStr(after('schedule_date'))!==dateStr(oldProp.schedule_date)
      ||String(after('schedule_time')??'').trim()!==String(oldProp.schedule_time??'').trim();
    const liveAfter=!(wantsDead===true||oldProp.is_dead===true)&&!(wantsRefunded===true||oldProp.is_token_refunded===true)&&oldProp.replicated!==true;
    const writeRow=q=>q.query(`UPDATE properties SET ${sets.join(',')} WHERE uid=$${i}`,vals);
    if(moved&&liveAfter){
      const{withSlot,slotErrorBody}=require('./utils/slot-guard');
      const slot=await withSlot(pool,{fieldExec:after('field_exec'),date:after('schedule_date'),time:after('schedule_time'),excludeUid:req.params.uid},writeRow);
      if(slot.error)return res.status(slot.error.status).json(slotErrorBody(slot.error));
    }else await writeRow(pool);
    // Keep visit_date_history.cancelled_on in sync when a visit is cancelled / un-cancelled here
    if(changes.is_dead){
      const{setCancelled,clearCancelled}=require('./utils/visit-history');
      const nh=changes.is_dead.new?setCancelled(oldProp.visit_date_history,oldProp.schedule_date):clearCancelled(oldProp.visit_date_history);
      await pool.query('UPDATE properties SET visit_date_history=$1 WHERE uid=$2',[JSON.stringify(nh),req.params.uid]);
    }
    const{rows:updated}=await pool.query('SELECT * FROM properties WHERE uid=$1',[req.params.uid]);
    res.json({success:true,property:updated[0]});
    // Log changes
    const logger=require('./utils/logger');
    if(Object.keys(changes).length){
      // Log status changes separately
      const reasonExtra=cancelReason?{cancel_reason:cancelReason}:{};
      if(changes.is_dead)logger.logStatusChange(req.params.uid,changes.is_dead.new?'visit_cancelled':'visit_uncancelled',changes.is_dead.old,changes.is_dead.new,req.user?.email,req.user?.name,reasonExtra).catch(()=>{});
      if(changes.is_token_refunded)logger.logStatusChange(req.params.uid,changes.is_token_refunded.new?'cancelled_post_token':'undo_cancelled_post_token',changes.is_token_refunded.old,changes.is_token_refunded.new,req.user?.email,req.user?.name,reasonExtra).catch(()=>{});
      if(changes.assigned_by)logger.logAssignment(req.params.uid,'assigned_by_changed',changes.assigned_by.old,changes.assigned_by.new,req.user?.email,req.user?.name,'admin_edit').catch(()=>{});
      if(changes.field_exec)logger.logAssignment(req.params.uid,'assigned_to_changed',changes.field_exec.old,changes.field_exec.new,req.user?.email,req.user?.name,'admin_edit').catch(()=>{});
      // Log full admin edit
      logger.logAdminEdit(req.params.uid,changes,req.user?.email,req.user?.name).catch(()=>{});
    }
  }catch(e){console.error('Admin update error:',e.message);res.status(500).json({error:e.message})}
});

// Admin: "Cancelled Pre Token" — cancels the deal in the Transaction Management
// Dashboard by writing its own database (db/tmdPool.js): deals.status='cancelled',
// cancel_phase='pre_token', no refund — exactly what the CRM's Cancel Pre-Token
// approval writes. Nothing on this row changes: is_dead and the Cancelled box are
// left alone.
const TMD_OFF={error:'CRM database not configured (TMD_DATABASE_URL)'};
const TMD_DEAL_SQL=`SELECT d.id,d.status,d.cancel_phase FROM deals d JOIN units u ON u.id=d.unit_id
  WHERE u.property_uid=$1 ORDER BY d.id DESC LIMIT 1`;
// Recording the Token Amount entry with its reference IS the payment in the CRM.
const TMD_TOKEN_PAID_SQL=`SELECT 1 FROM finance_entries WHERE deal_id=$1 AND kind='token_amount'
  AND booking_id IS NULL AND COALESCE(TRIM(reference),'')<>'' LIMIT 1`;
async function tmdState(db,deal){
  const paid=await db.query(TMD_TOKEN_PAID_SQL,[deal.id]);
  return{deal_id:deal.id,status:deal.status,cancel_phase:deal.cancel_phase,
    cancelled_pre_token:deal.status==='cancelled'&&deal.cancel_phase==='pre_token',token_paid:paid.rows.length>0};
}
app.get('/api/admin/crm-pre-token/:uid', isAuthenticated, isAdmin, async(req,res)=>{
  const tmdPool=require('./db/tmdPool');
  if(!tmdPool)return res.status(503).json(TMD_OFF);
  try{
    const{rows}=await tmdPool.query(TMD_DEAL_SQL,[req.params.uid]);
    if(!rows.length)return res.status(404).json({error:'No CRM deal for this property yet'});
    res.json(await tmdState(tmdPool,rows[0]));
  }catch(e){res.status(502).json({error:'CRM database error: '+e.message})}
});
app.post('/api/admin/crm-pre-token/:uid', isAuthenticated, isAdmin, async(req,res)=>{
  const tmdPool=require('./db/tmdPool');
  if(!tmdPool)return res.status(503).json(TMD_OFF);
  const uid=req.params.uid;
  try{
    const{rows:props}=await pool.query('SELECT * FROM properties WHERE uid=$1',[uid]);
    if(!props.length)return res.status(404).json({error:'UID not found'});
    const{amaSigned,AMA_LOCK_MSG}=require('./utils/ama-lock');
    if(amaSigned(props[0]))return res.status(409).json({error:AMA_LOCK_MSG,ama_locked:true});
    const reason=String(req.body?.reason||'').trim();
    if(!reason)return res.status(400).json({error:'Cancel reason is required'});
  }catch(e){return res.status(500).json({error:e.message})}

  const c=await tmdPool.connect();
  try{
    await c.query('BEGIN');
    const{rows}=await c.query(TMD_DEAL_SQL.replace('LIMIT 1','LIMIT 1 FOR UPDATE OF d'),[uid]);
    const deal=rows[0];
    const fail=async(code,error)=>{await c.query('ROLLBACK');res.status(code).json({error})};
    if(!deal)return fail(404,'No CRM deal for this property yet');
    if(deal.status==='cancelled')return fail(409,'The CRM deal is already cancelled');
    if((await c.query(TMD_TOKEN_PAID_SQL,[deal.id])).rows.length)
      return fail(409,'The token is already paid in the CRM — this is a post-token cancellation, not pre-token');
    const reason=String(req.body.reason).trim();
    const actor=`${req.user?.name||req.user?.email||'admin'} (supply forms)`;
    await c.query(`UPDATE deals SET status='cancelled',cancel_phase='pre_token',refund_required=false,updated_at=now() WHERE id=$1`,[deal.id]);
    // An open request from the CRM deal page is settled by this.
    await c.query(`UPDATE cancel_requests SET status='approved',decided_at=now(),
      decision_note='Cancelled Pre Token from the supply forms admin panel' WHERE deal_id=$1 AND status='pending'`,[deal.id]);
    await c.query(`INSERT INTO activity_log (deal_id,user_id,actor_name,action,detail) VALUES ($1,NULL,$2,'deal_cancelled',$3)`,
      [deal.id,actor,`Cancelled Pre-Token (supply forms admin panel) — ${reason}`]);
    await c.query('COMMIT');
    res.json({ok:true,...await tmdState(tmdPool,{...deal,status:'cancelled',cancel_phase:'pre_token'})});
    require('./utils/logger').logStatusChange(uid,'cancelled_pre_token',false,true,req.user?.email,req.user?.name,
      {cancel_reason:`Cancelled Pre Token : ${reason}`,crm_deal_id:deal.id}).catch(()=>{});
  }catch(e){
    await c.query('ROLLBACK').catch(()=>{});
    if(!res.headersSent)res.status(502).json({error:'CRM database error: '+e.message});
  }finally{c.release()}
});

// Columns a replicated copy resets to their default, so it restarts at Visit
// Completed: the post-visit form timestamps, mail flags and threads, the manual
// status, the cancel flags, and the records of the source's own deal (signed AMA,
// token transfer, key handover, CP bills, its Core seller home).
const REPLICATE_RESET=[
  'is_dead','is_token_refunded',
  'token_submitted_at','token_is_draft','token_deal_submitted_at','ama_submitted_at',
  'pending_request_submitted_at','listing_submitted_at','cp_bill_submitted_at','final_submitted_at',
  'token_request_email_sent','token_deal_email_sent','pending_request_email_sent','cp_bill_email_sent','final_email_sent',
  'email_thread_id','email_message_id','txn_mgmt_thread_id','txn_mgmt_message_id',
  'status_override','status_override_at',
  'signed_ama_url','ama_date','deal_transfer_date','deal_neft_reference','key_handover_date','core_home_id',
  'cp_sourcing_bill_url','cp_sourcing_invoice_no','cp_sourcing_bill_at',
  'cp_selling_bill_url','cp_selling_invoice_no','cp_selling_bill_at',
  'cp_selling_ats_bill_url','cp_selling_ats_invoice_no','cp_selling_ats_bill_at',
  'cp_sourcing_registry_bill_url','cp_sourcing_registry_invoice_no','cp_sourcing_registry_bill_at',
];

// Admin: Replicate a property into a new OH ID. Clones the FULL source row server-side —
// every column (incl. JSONB and columns owned by the other dashboards, with full timestamp
// precision) — except identity/control fields and shared external-resource handles
// (calendar/email ids, which must not be shared between two rows). New UID keeps the source's
// city code and uses the chosen source's code: OH{city}{C|D}{next}. Records replicated_from on
// the copy and flags the source row replicated=TRUE (shows "Got Replicated" in admin).
app.post('/api/admin/property/:uid/replicate', isAuthenticated, isAdmin, async(req,res)=>{
  try{
    const SRC_MAP={CP:'C',Direct:'D'};
    const source=req.body&&req.body.source;
    if(!SRC_MAP[source])return res.status(400).json({error:'source must be CP or Direct'});
    const lead_id=req.body&&req.body.lead_id!=null?String(req.body.lead_id).trim()||null:null;
    const srcUid=req.params.uid;
    const{rows}=await pool.query('SELECT uid FROM properties WHERE uid=$1',[srcUid]);
    if(!rows.length)return res.status(404).json({error:'UID not found'});
    // Reuse the source UID's city code (everything between OH and the trailing source char + digits).
    const m=String(srcUid).match(/^OH([A-Z]+)([A-Z])(\d+)$/);
    if(!m)return res.status(400).json({error:'Cannot parse OH ID prefix from '+srcUid});
    const prefix=`OH${m[1]}${SRC_MAP[source]}`;
    const{rows:mx}=await pool.query(`SELECT MAX(CAST(REPLACE(uid,$1,'') AS INTEGER)) AS max_num FROM properties WHERE uid LIKE $2`,[prefix,prefix+'%']);
    const newUid=prefix+String((mx[0].max_num||1000)+1);
    // Columns that get fresh values; everything else is copied verbatim from the source row.
    // The copy restarts at VISIT COMPLETED. Everything captured up to the visit, and
    // the form data typed since (so the forms prefill), is copied. Everything that
    // records what HAPPENED to the source after its visit is reset to the column
    // default (REPLICATE_RESET below), because it belongs to the source's deal, not
    // the copy's: OHGC1931 (from OHGC1733, 9 Oct 2026) came out "Cancelled Post
    // Token" / "Token Transferred", on the source's Core seller home and mail thread.
    // Replicating is THE way a dead lead comes back (nothing un-cancels — see
    // utils/no-uncancel.js), so the copy must be born live.
    const OVERRIDE=new Set(['uid','source','lead_id','created_at','updated_at','replicated','replicated_from',
      'gcal_event_id','gcal_creator_id']);
    // Exclude generated/identity columns (e.g. a generated "stage" column) — they reject explicit inserts.
    const{rows:colRows}=await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='properties' AND is_generated='NEVER' AND is_identity='NO'`);
    const have=new Set(colRows.map(r=>r.column_name));
    const copyCols=colRows.map(r=>r.column_name).filter(c=>!OVERRIDE.has(c));
    const insertCols=[...copyCols,'uid','source','lead_id','replicated','replicated_from'].map(c=>`"${c}"`).join(',');
    const selectExprs=[...copyCols.map(c=>`"${c}"`),'$1','$2','$3','FALSE','$4'].join(',');
    const resetSets=REPLICATE_RESET.filter(c=>have.has(c)).map(c=>`"${c}"=DEFAULT`);
    const client=await pool.connect();
    try{
      await client.query('BEGIN');
      // The copy is born live in the source's slot. If the source was cancelled, that slot may
      // since have gone to another visit — same no-overlap rule as every other route.
      const{checkSlotIn,slotErrorBody}=require('./utils/slot-guard');
      // A source whose visit is already done gives a copy that is a record of a past visit,
      // not a booking — no calendar slot to protect (and a past slot can't be moved anyway).
      const{rows:srcSlot}=await client.query('SELECT field_exec,schedule_date,schedule_time,visit_submitted_at FROM properties WHERE uid=$1',[srcUid]);
      const slotErr=srcSlot[0].visit_submitted_at?null:await checkSlotIn(client,{fieldExec:srcSlot[0].field_exec,date:srcSlot[0].schedule_date,time:srcSlot[0].schedule_time,excludeUid:srcUid});
      if(slotErr){await client.query('ROLLBACK');return res.status(slotErr.status).json(slotErrorBody(slotErr))}
      await client.query(`INSERT INTO properties(${insertCols}) SELECT ${selectExprs} FROM properties WHERE uid=$4`,[newUid,source,lead_id,srcUid]);
      // cancelled_on belongs to the source's cancellation, not the copy's visit.
      await client.query(`UPDATE properties SET ${resetSets.join(',')},
          visit_date_history = visit_date_history - 'cancelled_on' WHERE uid=$1`,[newUid]);
      await client.query('UPDATE properties SET replicated=TRUE,updated_at=NOW() WHERE uid=$1',[srcUid]);
      await client.query('COMMIT');
    }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e}
    finally{client.release()}
    res.json({success:true,uid:newUid});
    require('./utils/logger').log(newUid,'replicate','admin',req.user?.email,req.user?.name,{source_uid:srcUid,source,lead_id}).catch(()=>{});
  }catch(e){console.error('Replicate error:',e.message);res.status(500).json({error:e.message})}
});

// ── My Properties — user sees only their linked properties ──
app.get('/api/my-properties', isAuthenticated, async(req,res)=>{
  try{const vis=visibilityFilter(req.user);
    const baseWhere=vis.clause?`WHERE TRUE${vis.clause}`:'';
    const{rows}=await pool.query(`SELECT uid,city,locality,society_name,unit_no,tower_no,floor,area_sqft,configuration,
      demand_price,source,owner_broker_name,contact_no,assigned_by,field_exec,
      schedule_date,schedule_time,is_dead,is_token_refunded,
      schedule_submitted_at,visit_submitted_at,token_submitted_at,token_is_draft,
      token_deal_submitted_at,ama_submitted_at,pending_request_submitted_at,final_submitted_at,cp_bill_submitted_at,listing_submitted_at
      FROM properties ${baseWhere} ORDER BY created_at DESC`,vis.params);
    res.json(await annotateSocietyCategory(pool,rows))}catch(e){console.error('MyProps error:',e.message);res.status(500).json({error:e.message})}
});

// Diagnostic: test whether the logged-in user's Google token can write to Calendar.
// Visit /api/calendar/diag in the browser while logged in — returns the real Google error.
app.get('/api/calendar/diag', isAuthenticated, async(req,res)=>{
  try{
    // Admins/super can test another user's token via ?email=; everyone else tests their own.
    let targetEmail=req.user.email;
    if(req.query.email&&(req.user.is_super||req.user.is_admin))targetEmail=String(req.query.email).toLowerCase();
    const{rows}=await pool.query('SELECT email,google_access_token,google_refresh_token FROM users WHERE LOWER(email)=LOWER($1)',[targetEmail]);
    const u=rows[0]||{};
    const info={testedUser:targetEmail,found:!!rows.length,hasAccessToken:!!u.google_access_token,hasRefreshToken:!!u.google_refresh_token,appUrlSet:!!process.env.APP_URL};
    if(!rows.length)return res.json({ok:false,...info,error:'No such active user.'});
    if(!u.google_access_token&&!u.google_refresh_token)return res.json({ok:false,...info,error:'No Google token stored for this user — they must log out and log in again.'});
    const{diagnoseCalendar}=require('./utils/calendar');
    const id=await diagnoseCalendar({accessToken:u.google_access_token,refreshToken:u.google_refresh_token});
    res.json({ok:true,...info,testEventId:id,message:'Calendar insert+delete succeeded — calendar works for this user.'});
  }catch(e){
    res.json({ok:false,error:e.message,code:e.code||null,details:(e.errors||e.response?.data?.error||null)});
  }
});

const sendForm = (f) => [isAuthenticated, hasFormAccess, (_, r) => r.sendFile(path.join(__dirname, 'public', f))];
app.get('/schedule', ...sendForm('schedule.html'));
app.get('/visit', ...sendForm('visit.html'));
app.get('/token-request', ...sendForm('token-request.html'));
app.get('/token-deal', ...sendForm('token-deal.html'));
app.get('/ama-details', ...sendForm('ama-details.html'));
app.get('/pending-request', ...sendForm('pending-request.html'));
app.get('/final', ...sendForm('final.html'));
app.get('/listing', ...sendForm('listing.html'));
app.get('/cp-bill', ...sendForm('cp-bill.html'));
app.get('/admin', isAuthenticated, hasAdminPanelAccess, (_, r) => r.sendFile(path.join(__dirname, 'public/admin.html')));
app.get('/my-properties', isAuthenticated, (_, r) => r.sendFile(path.join(__dirname, 'public/my-properties.html')));
app.get('/', isAuthenticated, (_, r) => r.sendFile(path.join(__dirname, 'public/index.html')));

async function start() {
  try {
    await pool.query(MIGRATION_SQL); console.log('Migration done');
    await pool.query(COMPAT_SQL); console.log('Compat done, DB ready');
    await pool.query(LOGS_TABLE_SQL); console.log('Logs table ready');
    await pool.query(WA_INTERAKT_TABLE_SQL); console.log('WA Interakt table ready');
    require('./utils/whatsapp').init(pool);
    require('./utils/email-sender').init(pool);
    require('./utils/logger').init(pool);
    // Auto-seed user phone/roles if not yet populated
    const needSeed=await pool.query(`SELECT COUNT(*) as c FROM users WHERE phone IS NOT NULL AND phone!=''`);
    if(parseInt(needSeed.rows[0].c)===0){
      console.log('Seeding user phones & roles...');
      const SEED={
        'rahool@openhouse.in':{phone:'9899546824',is_top_manager:true},
        'ashish@openhouse.in':{phone:'9555666059',is_top_manager:true},
        'prashant@openhouse.in':{phone:'9289500953',is_top_manager:true},
        'abhishek.rathore@openhouse.in':{phone:'9452441498',can_assign:true},
        'aman.dixit@openhouse.in':{phone:'9266533475',can_assign:true,can_visit:true},
        'animesh.singh@openhouse.in':{phone:'9810826481',can_assign:true,can_visit:true},
        'arti.ahirwar@openhouse.in':{phone:'9289500948',can_assign:true},
        'deepak.mishra@openhouse.in':{phone:'8130724002',can_assign:true,can_visit:true},
        'deepak.rana@openhouse.in':{phone:'7428500192',can_assign:true,can_visit:true},
        'kavita.rawat@openhouse.in':{phone:'9311338216',can_assign:true},
        'nisha.deewan@openhouse.in':{phone:'9211599292',can_assign:true},
        'rahul.sheel@openhouse.in':{phone:'9289311664',can_assign:true,can_visit:true},
        'rupali.prasad@openhouse.in':{phone:'9289996738',can_assign:true},
        'sahil.singh@openhouse.in':{phone:'9217275007',can_assign:true,can_visit:true},
        'shashank.kumar@openhouse.in':{phone:'9205658886',can_assign:true},
        'sushmita.roy@openhouse.in':{phone:'9821700377',can_assign:true},
        'ashwani.sharma@openhouse.in':{phone:'9217710686',can_visit:true},
        'manish.sharma@openhouse.in':{phone:'7428500816',can_visit:true},
        'nishant.kumar@openhouse.in':{phone:'8130733966',can_visit:true},
        'praveen.kumar@openhouse.in':{phone:'9289996737',can_visit:true},
        'rahul.singh@openhouse.in':{phone:'9217710683',can_visit:true},
        'saurabh@openhouse.in':{phone:'9174286625'},
        'sahaj.dureja@openhouse.in':{phone:'8003297088'},
        'saransh.khera@openhouse.in':{phone:'8595594789'},
        'akash.teotia@openhouse.in':{phone:'9311338205'},
      };
      for(const[email,d]of Object.entries(SEED)){
        try{await pool.query(`UPDATE users SET phone=COALESCE(NULLIF($1,''),phone),can_assign=COALESCE($2,can_assign),can_visit=COALESCE($3,can_visit),is_top_manager=COALESCE($4,is_top_manager) WHERE LOWER(email)=LOWER($5)`,
          [d.phone||null,d.can_assign||false,d.can_visit||false,d.is_top_manager||false,email]);
        }catch(e){console.error(`Seed ${email}:`,e.message)}
      }
      console.log('User roles seeded');
    }
    const { rows } = await pool.query('SELECT COUNT(*)as c FROM master_societies');
    if (parseInt(rows[0].c) === 0) { for (const [c, l, s] of SOCIETIES) await pool.query('INSERT INTO master_societies(city,locality,society_name)VALUES($1,$2,$3)ON CONFLICT DO NOTHING', [c, l, s]); console.log(`Seeded ${SOCIETIES.length} societies`); }
    const uc = await pool.query('SELECT COUNT(*)as c FROM users');
    if (parseInt(uc.rows[0].c) === 0) { console.log('\n  ⚠  No users found. Add first admin via Render Shell.'); }
    app.listen(PORT, () => console.log(`\n  OPENHOUSE v6.3 — Dead+Visibility — Port ${PORT}\n`));
  } catch (e) { console.error('Startup failed:', e.message); process.exit(1); }
}
start();