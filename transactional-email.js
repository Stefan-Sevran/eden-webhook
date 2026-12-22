// Shared ECN transactional email design. Inline styles and table layout are
// intentional for email clients; no remote images, tracking pixels or scripts.
const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
function transactionalEmail({heading, body, eyebrow, urgent=false, actionLabel, actionUrl, secondary, footer}) {
  const safe = escapeHtml;
  let link="";
  if (actionUrl && actionLabel) {
    const url=new URL(actionUrl);
    if(url.protocol!=="https:" || url.username || url.password) throw Error("Invalid transactional email action URL");
    link='<tr><td style="padding:24px 0 8px"><table role="presentation" cellspacing="0" cellpadding="0"><tr><td bgcolor="#6645C4" style="border-radius:8px"><a href="'+safe(url.href)+'" style="display:inline-block;padding:14px 24px;color:#ffffff;font-size:15px;font-weight:700;text-decoration:none;font-family:Arial,sans-serif">'+safe(actionLabel)+'</a></td></tr></table></td></tr>';
  }
  const style=urgent?"color:#a32929;background:#fce9e9":"color:#5634ad;background:#f0eaff";
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>'+safe(heading)+'</title></head>'+
    '<body style="margin:0;background:#f5f3f9;color:#211b34;font-family:Arial,sans-serif"><table width="100%" role="presentation" cellspacing="0" cellpadding="0" style="background:#f5f3f9"><tr><td align="center" style="padding:28px 12px">'+
    '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px"><tr><td style="padding:0 4px 16px;color:#5634ad;font-size:20px;font-weight:700">Eden <span style="font-size:12px;color:#655d75;font-weight:400">CLINIC NETWORK</span></td></tr>'+
    '<tr><td bgcolor="#ffffff" style="border:1px solid #e9e4f1;border-top:4px solid #6645c4;border-radius:16px;padding:30px 26px"><table role="presentation" width="100%" cellspacing="0" cellpadding="0">'+
    (eyebrow?'<tr><td><span style="display:inline-block;padding:7px 11px;border-radius:6px;font-size:12px;font-weight:700;'+style+'">'+safe(eyebrow)+'</span></td></tr>':'')+
    '<tr><td><h1 style="font-size:25px;line-height:1.25;margin:20px 0 12px;color:#211b34">'+safe(heading)+'</h1></td></tr>'+
    '<tr><td style="font-size:16px;line-height:1.6;color:#494158">'+safe(body)+'</td></tr>'+link+
    (secondary?'<tr><td style="padding-top:16px;font-size:13px;line-height:1.5;color:#655d75">'+safe(secondary)+'</td></tr>':'')+
    '</table></td></tr><tr><td style="padding:20px 4px;font-size:12px;line-height:1.5;color:#655d75">'+safe(footer||"Eden Clinic Network · Automated operational notification")+'</td></tr></table></td></tr></table></body></html>';
}
function staffEmail({urgent,workspaceUrl}) {
  return transactionalEmail({
    heading:urgent?"Urgent patient safety concern":"New clinic activity",
    eyebrow:urgent?"URGENT · STAFF REVIEW":"STAFF NOTIFICATION",
    body:urgent?"A conversation requires prompt review by the clinic team. Sign in to review the message and coordinate any follow-up.":"There is new activity in your clinic workspace. Sign in to review the details and take the appropriate next action.",
    urgent, actionLabel:"Open Eden Workspace",actionUrl:workspaceUrl,
    secondary:"Patient information is kept inside your secure workspace."
  });
}
function appointmentEmail({clinicName,date}) {
  return transactionalEmail({heading:"Your upcoming appointment",eyebrow:"APPOINTMENT REMINDER",
    body:clinicName+" — "+date+".",
    secondary:"To turn off email or SMS reminders, send STOP REMINDERS to the clinic on Messenger.",
    footer:"Eden Clinic Network · Automated appointment reminder"});
}
module.exports={transactionalEmail,staffEmail,appointmentEmail};
