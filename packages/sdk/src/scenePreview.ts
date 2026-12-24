// SDK 0.35.0: the mock box's scene preview. One HTML page that draws a scene document the way
// a TV app would (docs/NATIVE-CLIENTS.md "Native scenes"), so a scene can be built with no
// Roku on the desk: open <mock box>/__bargames/scene-preview?url=/tv.json.
// It uses Inter, the font the TV apps ship, when the SDK's copy is there. A browser still
// measures text a little differently from a TV: keep 15% spare width.
// SDK 0.36.0: level 2 (clock, column, grid, corners, blends, borders, the slide order, the
// captions box), and "Older TV": the same scene with square corners and plain fills, as a
// Roku before OS 16 draws it. Emoji are never drawn, as on a TV.

import { SCENE_HEIGHT, SCENE_QR_PATH, SCENE_WIDTH } from "./scene.js";

export const SCENE_PREVIEW_PATH = "/__bargames/scene-preview";
export const SCENE_FONT_PATH = "/__bargames/fonts/";

const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]!);

/** The preview page for the scene at `url` (a path on the mock box, or an absolute link). */
export function scenePreviewHtml(url: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Scene preview</title><link rel="icon" href="data:,">
<style>
@font-face{font-family:SceneInter;font-weight:400;src:url(${SCENE_FONT_PATH}Inter-Regular.ttf)}
@font-face{font-family:SceneInter;font-weight:700;src:url(${SCENE_FONT_PATH}Inter-Bold.ttf)}
html,body{margin:0;height:100%;background:#000;overflow:hidden}
#stage{position:absolute;left:0;top:0;width:${SCENE_WIDTH}px;height:${SCENE_HEIGHT}px;transform-origin:0 0;overflow:hidden;font-family:SceneInter,system-ui,sans-serif;color:#fff}
#stage>div{position:absolute;inset:0}
.i{position:absolute;margin:0;line-height:1.2;box-sizing:border-box}
.t{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.t.wrap{white-space:normal;display:-webkit-box;-webkit-box-orient:vertical}
.col{display:flex;flex-direction:column;overflow:hidden}
.col p{position:static;margin:0;line-height:1.2;flex:none}
.grid{display:grid}
.grid div{display:flex;align-items:center;overflow:hidden;white-space:nowrap;min-width:0;min-height:0;box-sizing:border-box}
.qr{background:#fff;color:#000;display:flex;align-items:center;justify-content:center;text-align:center;font:600 22px system-ui;overflow:hidden}
#capbox{display:none;position:absolute;border:3px dashed #ff0;color:#ff0;font:600 26px system-ui;box-sizing:border-box;padding:6px 10px;inset:auto}
#note{position:fixed;left:8px;bottom:8px;font:12px system-ui;color:#fff;background:#000a;padding:4px 8px;border-radius:4px}
#note label{margin-left:10px;cursor:pointer}
</style></head><body><div id="stage"><div id="slide"></div><div id="over"></div><div id="capbox">captions and announcements</div></div>
<div id="note"><span id="say">loading…</span><label><input type="checkbox" id="plain"> Older TV</label><label><input type="checkbox" id="cap"> Captions box</label></div>
<script>
var SRC=${JSON.stringify(url)},QR=${JSON.stringify(SCENE_QR_PATH)},doc=null,raw="",got=0,tag="";
var cur=null,pos=-1,until=0,began=Date.now(),last={},seen={},waiting=[],first=true,afterEvery=false,jumped=null;
var stage=document.getElementById("stage"),say=document.getElementById("say"),plainBox=document.getElementById("plain"),capBox=document.getElementById("cap");
var EMOJI=/[\\u{1F000}-\\u{1FAFF}\\u{2600}-\\u{27BF}\\u{2B00}-\\u{2BFF}\\u{2300}-\\u{23FF}\\u{1F1E6}-\\u{1F1FF}\\u{FE0F}\\u{200D}\\u{20E3}\\u{E0020}-\\u{E007F}]/gu;
function fit(){var s=Math.min(innerWidth/${SCENE_WIDTH},innerHeight/${SCENE_HEIGHT});stage.style.transform="scale("+s+")";stage.style.left=(innerWidth-${SCENE_WIDTH}*s)/2+"px";stage.style.top=(innerHeight-${SCENE_HEIGHT}*s)/2+"px";}
addEventListener("resize",fit);fit();
function px(n){return (Number(n)||0)+"px"}
function str(v){return String(v==null?"":v).replace(EMOJI,"")}
function plain(){return plainBox.checked}
function okId(s){return typeof s.id==="string"&&/^[A-Za-z0-9_-]{1,40}$/.test(s.id)}
function isEvery(s){return okId(s)&&Number.isInteger(s.every)&&s.every>=1&&s.every<=1440}
function rotation(){return doc.slides.filter(function(s){return !isEvery(s)})}
function byId(id){for(var i=0;i<doc.slides.length;i++)if(doc.slides[i].id===id)return doc.slides[i];return null}
function look(e,it){e.className="i t";e.style.left=px(it.x);e.style.top=px(it.y);e.style.fontSize=px(it.size||40);e.style.fontWeight=it.bold?700:400;if(it.color)e.style.color=it.color;
 if(it.w){e.style.width=px(it.w);e.style.textAlign=it.align||"left";}if(it.h)e.style.maxHeight=px(it.h);if((it.lines||1)>1){e.className="i t wrap";e.style.webkitLineClamp=it.lines;}}
function left(it){return Math.max(0,Math.round((it.seconds||0)-(Date.now()-got)/1000))}
function countdown(it){var s=left(it);if(s<=0&&it.done!=null)return str(it.done);return it.format==="s"?String(s):Math.floor(s/60)+":"+("0"+s%60).slice(-2);}
function clock(it){var el=(Date.now()-got)/1000,t=(it.time||0)+el;if(it.shift&&el>=it.shift.in)t+=it.shift.by;t=((Math.floor(t)%86400)+86400)%86400;
 var h=Math.floor(t/3600),m=("0"+Math.floor(t%3600/60)).slice(-2);if(it.format==="H:mm")return h+":"+m;var h12=h%12||12;return h12+":"+m+(it.format==="h:mm"?"":h<12?" AM":" PM");}
function round(e,it){if(!plain()&&it.radius>0)e.style.borderRadius=px(Math.min(it.radius,Math.min(it.w,it.h)/2));}
function draw(el,items){el.textContent="";(items||[]).forEach(function(it){if(!it||typeof it!=="object")return;var e;
 if(it.type==="rect"){e=document.createElement("div");e.className="i";e.style.background=it.colorTo&&!plain()?"linear-gradient("+it.color+","+it.colorTo+")":it.color;round(e,it);
  if(it.border&&it.border.width>0)e.style.border=px(it.border.width)+" solid "+it.border.color;}
 else if(it.type==="image"){var u=String(it.url||"");if(u.split("?")[0]===QR){e=document.createElement("div");e.className="i qr";e.textContent="QR: "+decodeURIComponent((u.split("d=")[1]||"").split("&")[0]).slice(0,60);}
  else{e=document.createElement("img");e.className="i";e.src=new URL(u,new URL(SRC,location.href)).href;e.style.objectFit=it.fit==="fill"?"fill":it.fit==="cover"?"cover":"contain";}round(e,it);}
 else if(it.type==="text"){e=document.createElement("p");look(e,it);e.textContent=str(it.text);}
 else if(it.type==="countdown"){e=document.createElement("p");look(e,it);e.textContent=countdown(it);e._cd=it;}
 else if(it.type==="clock"){e=document.createElement("p");look(e,it);e.textContent=clock(it);e._ck=it;}
 else if(it.type==="progress"){e=document.createElement("div");e.className="i";e.style.background=it.track||"transparent";var b=document.createElement("div");b.style.height="100%";b.style.background=it.color;e.appendChild(b);e._pg=it;e._bar=b;}
 else if(it.type==="column"){e=document.createElement("div");e.className="i col";e.style.left=px(it.x);e.style.top=px(it.y);e.style.width=px(it.w);e.style.gap=px(it.gap);if(it.h)e.style.maxHeight=px(it.h);
  (it.items||[]).forEach(function(t){if(!t||typeof t!=="object")return;var p=document.createElement("p");p.className=(t.lines||1)>1?"t wrap":"t";p.style.fontSize=px(t.size||40);p.style.fontWeight=t.bold?700:400;if(t.color)p.style.color=t.color;p.style.textAlign=t.align||"left";if((t.lines||1)>1)p.style.webkitLineClamp=t.lines;p.textContent=str(t.text);e.appendChild(p);});}
 else if(it.type==="grid"){e=document.createElement("div");e.className="i grid";e.style.gridTemplateColumns="repeat("+it.cols+",1fr)";e.style.gridTemplateRows="repeat("+it.rows+",1fr)";e.style.gap=px(it.gap);e.style.fontSize=px(it.size||40);
  var just=it.align==="left"?"flex-start":it.align==="right"?"flex-end":"center";
  for(var n=0;n<it.rows*it.cols;n++){var c=(it.cells||[])[n],d=document.createElement("div");if(c!=null){var o=typeof c==="string"?{text:c}:c;d.textContent=str(o.text);d.style.justifyContent=just;d.style.color=o.color||it.color||"";d.style.fontWeight=(o.bold==null?it.bold:o.bold)?700:400;var f=o.fill||it.fill;if(f)d.style.background=f;if(!plain()&&it.radius>0)d.style.borderRadius=px(it.radius);}e.appendChild(d);}}
 else return;
 if(it.type!=="text"&&it.type!=="countdown"&&it.type!=="clock"&&it.type!=="column"){e.style.left=px(it.x);e.style.top=px(it.y);e.style.width=px(it.w);e.style.height=px(it.h);}
 el.appendChild(e);});}
function fade(on){var a=document.getElementById("slide");if(!on){a.style.transition="none";a.style.opacity=1;return;}a.style.transition="none";a.style.opacity=0;void a.offsetWidth;a.style.transition="opacity .4s";a.style.opacity=1;}
function paint(how){if(!cur)return;stage.style.background=cur.background||doc.background||"#000";draw(document.getElementById("slide"),cur.items);
 draw(document.getElementById("over"),cur.overlay===false?[]:doc.overlay);fade(how==="fade");
 var cb=document.getElementById("capbox"),c=doc.captions;if(capBox.checked&&c&&c.w>=600&&c.h>=80){cb.style.display="block";cb.style.left=px(c.x);cb.style.top=px(c.y);cb.style.width=px(c.w);cb.style.height=px(c.h);}else cb.style.display="none";
 tick();var r=rotation();say.textContent=(isEvery(cur)?"every "+cur.every+" min":"slide "+(r.indexOf(cur)+1)+" / "+r.length)+(cur.id?" ("+cur.id+")":"")+" · "+Math.ceil(raw.length/1024)+" KB · fetch every "+(doc.refresh||15)+" s";}
function show(s){cur=s;until=Date.now()+Math.max(3,Math.min(3600,s.seconds||12))*1000;var tr=s.transition||doc.transition||"fade";paint(tr==="none"?"none":"fade");}
function due(){var best=null,over=0,now=Date.now();doc.slides.forEach(function(s){if(!isEvery(s))return;var o=now-(last[s.id]||began)-s.every*60000;if(o>=0&&(!best||o>over)){best=s;over=o;}});return best;}
function advance(){var s;
 while(waiting.length){s=byId(waiting.shift());if(s){jumped=s.id;return show(s);}}
 if(!afterEvery){s=due();if(s){last[s.id]=Date.now();afterEvery=true;return show(s);}}
 var r=rotation();if(!r.length)return;pos=(pos+1)%r.length;if(jumped&&r[pos].id===jumped&&r.length>1)pos=(pos+1)%r.length;jumped=null;afterEvery=false;show(r[pos]);}
function tick(){[].forEach.call(stage.querySelectorAll(".i"),function(e){if(e._cd)e.textContent=countdown(e._cd);if(e._ck)e.textContent=clock(e._ck);
 if(e._pg){var p=e._pg,v=p.value||0;if(p.to!=null&&p.seconds>0)v=v+(p.to-v)*Math.min(1,(Date.now()-got)/1000/p.seconds);e._bar.style.width=Math.max(0,Math.min(1,v))*100+"%";}});
 if(!doc||!cur||Date.now()<until)return;var r=rotation();
 // One slide in the rotation stays up; it ends only when a "next" or "every" slide waits.
 if(r.length>1||r.indexOf(cur)<0||waiting.length||(!afterEvery&&due()))advance();}
function take(d){doc=d;var here={};d.slides.forEach(function(s){if(okId(s))here[s.id]=1;if(s.next===true&&okId(s)&&!isEvery(s)&&!seen[s.id]){seen[s.id]=1;if(!first)waiting.push(s.id);}});
 Object.keys(seen).forEach(function(id){if(!here[id])delete seen[id];});waiting=waiting.filter(function(id){return here[id]});first=false;
 var r=rotation(),same=cur&&cur.id?byId(cur.id):null;
 if(same){cur=same;if(r.indexOf(same)>=0)pos=r.indexOf(same);paint(d.change==="fade"?"fade":"none");}
 else if(cur&&pos>=0&&pos<r.length){cur=r[pos];paint(d.change==="fade"?"fade":"none");}
 else{pos=-1;advance();}}
function load(){var h={};if(tag)h["If-None-Match"]=tag;fetch(SRC,{headers:h,cache:"no-store",redirect:"manual"}).then(function(r){
 if(r.status===304)return null;if(r.type==="opaqueredirect"||r.status>=300&&r.status<400)throw new Error("the link redirects");if(r.status!==200)throw new Error("HTTP "+r.status);tag=r.headers.get("etag")||"";return r.text();})
 .then(function(t){if(t==null)return;if(t===raw)return;var d=JSON.parse(t);if(d.v!==1)throw new Error('"v" must be 1');if(!Array.isArray(d.slides)||!d.slides.length)throw new Error("no slides");raw=t;got=Date.now();take(d);})
 .catch(function(e){say.textContent="can't show it: "+e.message+(doc?" (keeping the last good one)":"");})
 .then(function(){setTimeout(load,Math.max(5,Math.min(3600,(doc&&doc.refresh)||15))*1000);});}
plainBox.onchange=capBox.onchange=function(){paint("none")};
if(/[?&]plain=1/.test(location.search))plainBox.checked=true;
setInterval(tick,250);load();
</script><noscript>${esc(url)}</noscript></body></html>`;
}
