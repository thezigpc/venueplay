// SDK 0.35.0: the mock box's scene preview. One HTML page that draws a scene document the way
// a TV app would (docs/NATIVE-CLIENTS.md "Native scenes"), so a scene can be built with no
// Roku on the desk: open <mock box>/__bargames/scene-preview?url=/tv.json.
// It uses Inter, the font the TV apps ship, when the SDK's copy is there. A browser still
// measures text a little differently from a TV: keep 15% spare width.

import { SCENE_HEIGHT, SCENE_QR_PATH, SCENE_WIDTH } from "./scene.js";

export const SCENE_PREVIEW_PATH = "/__bargames/scene-preview";
export const SCENE_FONT_PATH = "/__bargames/fonts/";

const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]!);

/** The preview page for the scene at `url` (a path on the mock box, or an absolute link). */
export function scenePreviewHtml(url: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Scene preview</title>
<style>
@font-face{font-family:SceneInter;font-weight:400;src:url(${SCENE_FONT_PATH}Inter-Regular.ttf)}
@font-face{font-family:SceneInter;font-weight:700;src:url(${SCENE_FONT_PATH}Inter-Bold.ttf)}
html,body{margin:0;height:100%;background:#000;overflow:hidden}
#stage{position:absolute;left:0;top:0;width:${SCENE_WIDTH}px;height:${SCENE_HEIGHT}px;transform-origin:0 0;overflow:hidden;font-family:SceneInter,system-ui,sans-serif;color:#fff}
#stage>div{position:absolute;inset:0}
.i{position:absolute;margin:0;line-height:1.2}
.t{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.t.wrap{white-space:normal;display:-webkit-box;-webkit-box-orient:vertical}
.qr{background:#fff;color:#000;display:flex;align-items:center;justify-content:center;text-align:center;font:600 22px system-ui;overflow:hidden}
#note{position:fixed;left:8px;bottom:8px;font:12px system-ui;color:#fff;background:#000a;padding:4px 8px;border-radius:4px}
</style></head><body><div id="stage"><div id="slide"></div><div id="over"></div></div><div id="note">loading…</div>
<script>
var SRC=${JSON.stringify(url)},QR=${JSON.stringify(SCENE_QR_PATH)},doc=null,raw="",got=0,idx=0,until=0,tag="";
var stage=document.getElementById("stage"),note=document.getElementById("note");
function fit(){var s=Math.min(innerWidth/${SCENE_WIDTH},innerHeight/${SCENE_HEIGHT});stage.style.transform="scale("+s+")";stage.style.left=(innerWidth-${SCENE_WIDTH}*s)/2+"px";stage.style.top=(innerHeight-${SCENE_HEIGHT}*s)/2+"px";}
addEventListener("resize",fit);fit();
function px(n){return (Number(n)||0)+"px"}
function look(e,it){e.className="i t";e.style.left=px(it.x);e.style.top=px(it.y);e.style.fontSize=px(it.size||40);e.style.fontWeight=it.bold?700:400;if(it.color)e.style.color=it.color;
 if(it.w){e.style.width=px(it.w);e.style.textAlign=it.align||"left";}if(it.h)e.style.maxHeight=px(it.h);if((it.lines||1)>1){e.className="i t wrap";e.style.webkitLineClamp=it.lines;}}
function clock(it){var s=Math.max(0,Math.round((it.seconds||0)-(Date.now()-got)/1000));if(s<=0&&it.done!=null)return it.done;return it.format==="s"?String(s):Math.floor(s/60)+":"+("0"+s%60).slice(-2);}
function draw(el,items){el.textContent="";(items||[]).forEach(function(it){if(!it||typeof it!=="object")return;var e;
 if(it.type==="rect"){e=document.createElement("div");e.className="i";e.style.background=it.color;}
 else if(it.type==="image"){var u=String(it.url||"");if(u.split("?")[0]===QR){e=document.createElement("div");e.className="i qr";e.textContent="QR: "+decodeURIComponent((u.split("d=")[1]||"").split("&")[0]).slice(0,60);}
  else{e=document.createElement("img");e.className="i";e.src=new URL(u,new URL(SRC,location.href)).href;e.style.objectFit=it.fit==="fill"?"fill":it.fit==="cover"?"cover":"contain";}}
 else if(it.type==="text"){e=document.createElement("p");look(e,it);e.textContent=String(it.text==null?"":it.text);}
 else if(it.type==="countdown"){e=document.createElement("p");look(e,it);e.textContent=clock(it);e._cd=it;}
 else if(it.type==="progress"){e=document.createElement("div");e.className="i";e.style.background=it.track||"transparent";var b=document.createElement("div");b.style.height="100%";b.style.background=it.color;e.appendChild(b);e._pg=it;e._bar=b;}
 else return;
 if(it.type!=="text"&&it.type!=="countdown"){e.style.left=px(it.x);e.style.top=px(it.y);e.style.width=px(it.w);e.style.height=px(it.h);}
 el.appendChild(e);});}
function tick(){[].forEach.call(stage.querySelectorAll(".i"),function(e){if(e._cd)e.textContent=clock(e._cd);
 if(e._pg){var p=e._pg,v=p.value||0;if(p.to!=null&&p.seconds>0)v=v+(p.to-v)*Math.min(1,(Date.now()-got)/1000/p.seconds);e._bar.style.width=Math.max(0,Math.min(1,v))*100+"%";}});
 if(doc&&doc.slides&&doc.slides.length>1&&Date.now()>=until){idx=(idx+1)%doc.slides.length;show();}}
function show(){if(!doc||!doc.slides||!doc.slides.length)return;if(idx>=doc.slides.length)idx=0;var s=doc.slides[idx];
 stage.style.background=s.background||doc.background||"#000";draw(document.getElementById("slide"),s.items);draw(document.getElementById("over"),doc.overlay);
 until=Date.now()+Math.max(3,Math.min(3600,s.seconds||12))*1000;tick();
 note.textContent="slide "+(idx+1)+" / "+doc.slides.length+" · "+Math.ceil(raw.length/1024)+" KB · every "+(doc.refresh||15)+" s";}
function load(){var h={};if(tag)h["If-None-Match"]=tag;fetch(SRC,{headers:h,cache:"no-store",redirect:"manual"}).then(function(r){
 if(r.status===304)return null;if(r.type==="opaqueredirect"||r.status>=300&&r.status<400)throw new Error("the link redirects");if(r.status!==200)throw new Error("HTTP "+r.status);tag=r.headers.get("etag")||"";return r.text();})
 .then(function(t){if(t==null)return;if(t===raw)return;var d=JSON.parse(t);if(d.v!==1)throw new Error('"v" must be 1');raw=t;doc=d;got=Date.now();show();})
 .catch(function(e){note.textContent="can't show it: "+e.message+(doc?" (keeping the last good one)":"");})
 .then(function(){setTimeout(load,Math.max(5,Math.min(3600,(doc&&doc.refresh)||15))*1000);});}
setInterval(tick,250);load();
</script><noscript>${esc(url)}</noscript></body></html>`;
}
