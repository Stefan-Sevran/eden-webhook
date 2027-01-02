'use strict';
// Identical enum-only read contract used on server and browser. No evaluation or authorization.
(function(root,factory){
  const api=factory();
  if(typeof module==='object'&&module.exports)module.exports=api;
  else root.EdenWorkspaceIntelligenceContract=api;
})(typeof globalThis==='object'?globalThis:this,()=>{
  const VERSION='ecn-workspace-intelligence-read-v1';
  const ENGINE='3f40b27c7fb38a06440a47281f46446cfe7bbaebc75fd913fe177ea5f006765a';
  const exact=(v,keys)=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
  const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
  const rev=v=>Number.isSafeInteger(v)&&v>=1;
  const inSet=(v,s)=>s.includes(v);
  const kinds=['booking','reschedule','cancellation','information','follow_up','staff_help','other'];
  const states=['pending','awaiting_confirmation','awaiting_verification','uncertain','answered','withdrawn'];
  const reviews=['none','verify_reported_outcome','review_missing_details','review_confirmation','review_ambiguity','review_contact_preference','check_clinic_knowledge','review_information_gap','review_reply_candidate','review_answer_candidate','review_callback_candidate','review_staff_help_candidate','review_clinic_policy','review_cancellation_candidate','review_reschedule_candidate','review_booking_candidate','review_request'];
  const modes=['telephone_callback','sms_reply','messenger_reply','whatsapp_reply','webchat_reply','current_chat_reply','human_now','ai_now','unspecified_follow_up','other_contact'];
  const purposes=['delivery','immediate_assistance','reminder_configuration','conversation_preference','unresolved'];
  const terminal=s=>s==='answered'||s==='withdrawn';
  function preferences(items,conversation=false){
    return Array.isArray(items)&&items.length<=96&&items.every(p=>exact(p,['mode','state','condition','purpose'])&&
      modes.includes(p.mode)&&['requested','declined','withdrawn','uncertain','reported_satisfied'].includes(p.state)&&
      ['unconditional','conditional','uncertain'].includes(p.condition)&&purposes.includes(p.purpose)&&
      (conversation?p.purpose==='conversation_preference':!['conversation_preference','unresolved'].includes(p.purpose)));
  }
  function validScope(s){return exact(s,['accountId','locationId'])&&uuid(s.accountId)&&uuid(s.locationId);}
  function validateCard(c,scope){
    if(!validScope(scope)||!exact(c,['source','safety','status','humanReviewRequired','requests','conversationContactObservations','operationalFacts','executionAuthorized'])||
      !exact(c.source,['accountId','locationId','conversationId','sourceRevision','channel'])||
      c.source.accountId!==scope.accountId||c.source.locationId!==scope.locationId||!uuid(c.source.conversationId)||!rev(c.source.sourceRevision)||
      !['voice','messenger'].includes(c.source.channel)||c.executionAuthorized!==false||
      !exact(c.operationalFacts,['booking','visit','revenue','payment'])||!Object.values(c.operationalFacts).every(v=>v==='not_assessed')||
      !exact(c.safety,['signal','coverage','reviewRequired'])||!['complete_history','partial_history','unavailable'].includes(c.safety.coverage)||
      !['present','uncertain','unassessed','not_indicated'].includes(c.safety.signal)||
      c.safety.reviewRequired!==(c.safety.signal!=='not_indicated')||
      !['ready_for_review','review_required','safety_review','no_open_request'].includes(c.status)||
      c.humanReviewRequired!==(c.status!=='no_open_request')||
      !Array.isArray(c.requests)||c.requests.length>48||!preferences(c.conversationContactObservations,true))return false;
    if(c.safety.reviewRequired)return c.status==='safety_review'&&c.requests.length===0&&c.conversationContactObservations.length===0;
    if(c.status==='safety_review')return false;
    if(c.safety.coverage!=='complete_history')return c.status==='review_required'&&c.requests.length===0&&c.conversationContactObservations.length===0;
    const ids=new Set();let observations=c.conversationContactObservations.length;
    for(const q of c.requests){
      if(!exact(q,['requestId','requestRevision','kind','observedState','review','contactMode','contactObservations','executionAuthorized'])||
        !rev(q.requestId)||q.requestId>48||ids.has(q.requestId)||!rev(q.requestRevision)||q.requestRevision>48||
        !kinds.includes(q.kind)||!states.includes(q.observedState)||!reviews.includes(q.review)||q.executionAuthorized!==false||
        !preferences(q.contactObservations)||terminal(q.observedState)!==(q.review==='none'))return false;
      ids.add(q.requestId);observations+=q.contactObservations.length;
      if(q.contactMode!==null){
        if(c.status!=='ready_for_review'||q.observedState!=='pending'||!modes.includes(q.contactMode)||c.conversationContactObservations.length||
          q.contactObservations.length!==1)return false;
        const p=q.contactObservations[0];
        if(p.mode!==q.contactMode||p.state!=='requested'||p.condition!=='unconditional'||p.purpose!==(q.contactMode==='human_now'?'immediate_assistance':'delivery'))return false;
        if(q.contactMode==='telephone_callback'?(q.kind!=='follow_up'||q.review!=='review_callback_candidate'):
          q.contactMode==='human_now'?(q.kind!=='staff_help'||q.review!=='review_staff_help_candidate'):
          (!['sms_reply','messenger_reply','whatsapp_reply','webchat_reply','current_chat_reply'].includes(q.contactMode)||!['follow_up','information'].includes(q.kind)||q.review!=='review_reply_candidate'))return false;
      }
      if(q.observedState==='awaiting_verification'&&q.review!=='verify_reported_outcome'&&c.status==='ready_for_review')return false;
    }
    if(observations>96)return false;
    const active=c.requests.some(q=>!terminal(q.observedState));
    return c.status==='review_required'||(c.status==='ready_for_review'?active:!active);
  }
  function validateEnvelope(e,scope){
    if(!exact(e,['version','engineContractDigest','scope','cards','truncated'])||e.version!==VERSION||e.engineContractDigest!==ENGINE||!validScope(scope)||
      !validScope(e.scope)||e.scope.accountId!==scope.accountId||e.scope.locationId!==scope.locationId||typeof e.truncated!=='boolean'||
      !Array.isArray(e.cards)||e.cards.length>100||!e.cards.every(c=>validateCard(c,scope)))return false;
    return new Set(e.cards.map(c=>c.source.conversationId)).size===e.cards.length;
  }
  return Object.freeze({VERSION,ENGINE,uuid,validScope,validateCard,validateEnvelope});
});
