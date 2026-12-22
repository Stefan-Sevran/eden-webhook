const test=require("node:test");
const assert=require("node:assert/strict");
const {staffEmail,appointmentEmail,transactionalEmail}=require("../transactional-email");
const {createAppointmentReminderSender}=require("../appointment-reminders");
test("urgent and routine staff notifications share responsive ECN layout and private workspace CTA",()=>{
  const workspaceUrl="https://clinicnet.live/clinic/?view=daily&account=synthetic";
  const urgent=staffEmail({urgent:true,workspaceUrl});
  const normal=staffEmail({urgent:false,workspaceUrl});
  assert.match(urgent,/URGENT · STAFF REVIEW/);
  assert.doesNotMatch(normal,/URGENT/);
  for(const html of [urgent,normal]){
    assert.match(html,/Eden .*CLINIC NETWORK/);
    assert.match(html,/Open Eden Workspace/);
    assert.match(html,/view=daily&amp;account=synthetic/);
    assert.doesNotMatch(html,/<script|<img|trouble breathing/i);
  }
  assert.equal(urgent,staffEmail({urgent:true,workspaceUrl}));
  assert.throws(()=>transactionalEmail({heading:"Test",actionLabel:"Open",actionUrl:"javascript:alert(1)"}));
});
test("reminder escapes clinic-supplied text and preserves plain-text alternative",async()=>{
  const bad="<img src=x onerror=alert(1)>";
  const html=appointmentEmail({clinicName:bad,date:"January 14, 4 PM"});
  assert.doesNotMatch(html,/<img/);
  assert.match(html,/&lt;img/);
  let mail;
  const sender=createAppointmentReminderSender({resendKey:"synthetic",fromEmail:"eden@example.test",fetchImpl:async(_url,o)=>{
    mail=JSON.parse(o.body);return Response.json({id:"test"});
  }});
  assert.equal(await sender.send({channel:"email",contact:"fake@example.test",clinicName:"Fictional clinic",date:"January 14, 4 PM",job:{event_key:"example",revision:"1",kind:"reminder"}}),true);
  assert.match(mail.text,/STOP REMINDERS/);
  assert.match(mail.html,/STOP REMINDERS/);
  assert.match(mail.html,/Fictional clinic/);
});
