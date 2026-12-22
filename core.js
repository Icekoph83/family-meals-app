/* Family Meals core logic: plain functions with no page, network or storage access, so they can be unit tested
   (tests/core.test.mjs) and shared by the main app and the Cook tab. Loaded before the app's own scripts.
   Works in the browser (window.FMCore) and in Node (module.exports). */
(function (root) {
"use strict";

/* ---- dates and weeks ---- */
function isoD(d){return d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0")+"-"+String(d.getDate()).padStart(2,"0")}
function localIso(d){return isoD(d||new Date())}
/* The Saturday that starts the week a date falls in (weeks are filed under their Saturday). */
function satOf(iso){var p=String(iso||"").split("-");if(p.length<3)return "";var d=new Date(+p[0],+p[1]-1,+p[2]);d.setDate(d.getDate()-((d.getDay()+1)%7));return isoD(d)}
function addDays(iso,n){var p=iso.split("-");var d=new Date(+p[0],+p[1]-1,+p[2]);d.setDate(d.getDate()+n);return isoD(d)}
function rawWk(m){return m.week||satOf(m.date)||""}
/* Weeks never overlap: a week starts on the day of its first meal and ends the day before the next week starts.
   A meal dated on or after a later week's first day counts in that later week, so one day is never split across two weeks. */
function wkOf(m,meals){var k=rawWk(m);if(!k||!m.date)return k;var st={};(meals||[]).forEach(function(x){var q=rawWk(x);if(q&&x.date&&(!st[q]||x.date<st[q]))st[q]=x.date});
  var best=k,bs=st[k]||m.date;Object.keys(st).forEach(function(q){var d=st[q];if(d<=m.date&&(d>bs||d===bs&&q>best)){best=q;bs=d}});return best}
function weekKeys(meals){var o={};(meals||[]).forEach(function(m){var k=wkOf(m,meals);if(k)o[k]=1});return Object.keys(o).sort()}
/* The week to show now. A plan's last night can fall on the next Saturday (a Sun-Sat plan filed under its Saturday key),
   so first use the week that today's meal belongs to. */
function curWk(meals,today){var ks=weekKeys(meals);if(!ks.length)return "";
  var tm=(meals||[]).filter(function(m){return m.date===today&&wkOf(m,meals)})[0];if(tm)return wkOf(tm,meals);
  var t=satOf(today);if(ks.indexOf(t)>=0)return t;var past=ks.filter(function(k){return k<=t});return past.length?past[past.length-1]:ks[0]}
function mealsIn(meals,k,today){var cw=null;return (meals||[]).filter(function(m){var w=wkOf(m,meals);if(w)return w===k;if(cw===null)cw=curWk(meals,today);return k===cw})
  .sort(function(a,b){var x=a.date||"",y=b.date||"";return x<y?-1:x>y?1:(a.order||0)-(b.order||0)})}

/* ---- matching recipe ingredients to pantry items ---- */
var BASIC={oil:1,salt:1,pepper:1,water:1,sugar:1};
var GEN={sauce:1,milk:1,powder:1,oil:1,paste:1,broth:1,stock:1,juice:1,vinegar:1};
function coverage(rec,sources){var have=[],miss=[];(rec.ingredients||[]).forEach(function(i){var t=toks(i.name);var head=t[t.length-1];var nm=String(i.name).toLowerCase();
  if(!t.length||BASIC[head]||/\b(salt|pepper|water)\b/.test(nm)){return}
  var wantCan=/\bcans?\b/i.test(i.amt||""),wantJar=/\bjars?\b/i.test(i.amt||"");
  var c=candList(i,sources).filter(function(x){var P=toks(x.it.name).concat(toks(x.it.size));var hit=t.filter(function(w){return P.indexOf(w)>=0});
    if(hit.length/t.length<0.5)return false;if(GEN[head]&&t.length>1&&hit.length<2)return false;
    var txt=(x.it.name+" "+(x.it.size||"")).toLowerCase();if(wantCan&&!/\bcans?\b|canned|\bfl\b|carton|tetra/.test(txt))return false;if(wantJar&&!/\bjar/.test(txt))return false;return true});if(c[0])have.push(i.name.split(",")[0].replace(/\(.*?\)/g,"").trim()+" → "+c[0].it.name);else miss.push(i.name.split(",")[0].replace(/\(.*?\)/g,"").trim())});return {have:have,miss:miss}}
var PSTOP={traditional:1,style:1,original:1,classic:1,premium:1,gourmet:1,fresh:1,small:1,medium:1,large:1,whole:1,extra:1,firm:1,low:1,sodium:1,shredded:1,grated:1,sliced:1,diced:1,minced:1,chopped:1,crumbled:1,pressed:1,drained:1,rinsed:1,cubed:1,halved:1,torn:1,optional:1,plain:1,ground:1,dried:1,the:1,and:1,pantry:1,from:1,of:1,to:1,for:1,a:1,about:1,more:1,mixed:1,boneless:1,skinless:1,frozen:1,canned:1,can:1};
function toks(t){t=String(t||"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/\bwith added [a-z]+|\bfortified\b/g," ").replace(/\b(no[- ]salt[- ]added|low[- ]sodium|reduced[- ]sodium|unsalted)\b/g," ").replace(/\(.*?\)/g," ").split(",")[0].split(/ or /)[0];
  return t.split(/[^a-z]+/).filter(function(w){return w.length>1&&!PSTOP[w]}).map(function(w){return w.replace(/ies$/,"y").replace(/oes$/,"o").replace(/([^s])s$/,"$1")})}
var PDQ={powder:1,sauce:1,paste:1,extract:1,oil:1,juice:1,seasoning:1,salt:1,flake:1,soup:1,crushed:1,crumb:1,panko:1,couscou:1,tortellini:1,ravioli:1,creamer:1,pesto:1,cracker:1,chip:1,cookie:1,bar:1,dressing:1,tea:1,rub:1};
/* Variety words: when the recipe and the pantry item name different kinds of the same thing (green vs red lentils,
   corn vs flour tortillas, sesame vs poppy seeds), they are not a match at all. */
var KIND={};"corn flour wheat white black green red brown yellow russet sweet baby cherry grape lemon lime chicken vegetable beef pork turkey coconut almond oat peanut soy cashew whole skim garlic onion chili cinnamon curry cocoa baking poppy sesame mustard italian poultry guacamole taco cajun wine balsamic cider apple rice basmati jasmine cannellini kidney pinto navy bell cayenne dijon celery pumpkin".split(" ").forEach(function(w){KIND[w]=1});
var KEQ={cherry:"grape",grape:"cherry",chili:"pepper",pepper:"chili"};
var TAILOK={base:1,pepper:1,leaf:1,leave:1,blend:1,seed:1,stick:1,bulb:1,head:1,bunch:1,pod:1,clove:1,bottle:1,jar:1,can:1,bag:1,pack:1,block:1,tub:1,carton:1,crown:1,pita:1,flake:1};
var HARDK={wine:1,balsamic:1,cider:1,peanut:1,almond:1,cashew:1,coconut:1,oat:1,cocoa:1,chestnut:1,cayenne:1};
var FRESHH={garlic:1,ginger:1,cilantro:1,basil:1,parsley:1,mint:1,dill:1,chive:1,scallion:1,thyme:1,rosemary:1,sage:1,lemon:1,lime:1,onion:1,spinach:1};
var PWEAK={smoked:1,toasted:1,neutral:1,unsweetened:1,organic:1,natural:1,pure:1,sichuan:1,white:0};
var PVAR={celery:1,sweet:1,garlic:1,onion:1,seasoned:1,cannellini:1,kidney:1,black:1,pinto:1,navy:1,green:1,red:1,brown:1,wild:1,jasmine:1,basmati:1,smoked:0};
var PSYN={panko:["crumb"],broth:["base","bouillon","stock"],stock:["base","bouillon","broth"]};
/* Water is always assumed, so it never matches the pantry; "water plus 1 tsp chicken base" matches the base;
   "vegetable or chicken base" tries both kinds. */
function ingClean(n){n=String(n||"");if(/^\s*(cold |hot |warm |boiling |filtered )?water\b/i.test(n)&&!/\b(plus|with|and)\b/i.test(n.split(",")[0]))return "";
  return n.replace(/\bgarlic cloves?\b|\bcloves? (of )?garlic\b/i,"garlic").replace(/\bbouillon (paste|concentrate)\b/i,"bouillon base").replace(/^\s*(cold |hot |warm )?water\s+(plus|with|and)\s+(about\s+)?[\d\/\.\s]*(tsp|teaspoons?|tbsp|tablespoons?|cups?|oz)?\.?\s*(of\s+)?/i,"")}
function candList(ing,items){var nm=ingClean(ing.name);if(!nm)return [];if(nm!==ing.name)ing=Object.assign({},ing,{name:nm});
  var alt=/\(or ([^)]+)\)/i.exec(String(ing.name||""));
  if(!alt){var seg=String(ing.name).split(",")[0],om=/^(.*?)\b([a-z-]+) or ([a-z-]+) ((?:[a-z-]+ )?(?:broth|stock|base|bouillon|beans|rice|pasta|tomatoes|milk|flour|vinegar|oil))\s*$/i.exec(seg);
    if(om){var rest=String(ing.name).slice(seg.length);ing=Object.assign({},ing,{name:om[1]+om[2]+" "+om[4]+rest});alt=[null,om[1]+om[3]+" "+om[4]]}}
  var a=candList1(ing,items);
  if(alt){var b=candList1({name:alt[1],amt:ing.amt},items);var seen={};a.forEach(function(x){seen[x.it.id]=x});b.forEach(function(x){var o=seen[x.it.id];if(!o){x.alt=true;a.push(x)}else if(x.cov>o.cov){o.cov=x.cov;o.s=Math.max(o.s,x.s)}});a.sort(function(p,q){return q.cov-p.cov||q.s-p.s})}
  return a}
function candList1(ing,items){var I=toks(ing.name);if(!I.length)return [];var head=I[I.length-1];var out=[];var syn=PSYN[head]||[];
  var wantFresh=!!FRESHH[head]&&!/\b(dried|dry|ground|powder|flake|freeze|jarred|minced jar)\b/i.test(String(ing.name)+" "+String(ing.amt||""));
  items.forEach(function(it){if(wantFresh&&/\b(dried|freeze.?dried|ground|powder|flakes?|leaves|juice|jar)\b/i.test(String(it.name)+" "+String(it.size||"")))return;var P=toks(it.name);var hd=P.indexOf(head)>=0||syn.some(function(w){return P.indexOf(w)>=0});var m=I.filter(function(w){return P.indexOf(w)>=0}).length+(P.indexOf(head)<0&&hd?1:0);if(!m||!hd)return;
    if(P.some(function(w){return PDQ[w]&&I.indexOf(w)<0&&syn.indexOf(w)<0&&!(PSYN[w]&&I.indexOf(w)>=0)}))return;
    if(/\bsupplement\b/i.test(it.name)||it.leftover||/^leftovers?\b/i.test(String(it.name)))return;
    var raw=String(ing.name||"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase(),rawNP=raw.replace(/\(.*?\)/g," "),RW=raw.split(/[^a-z]+/).map(function(w){return w.replace(/ies$/,"y").replace(/oes$/,"o").replace(/([^s])s$/,"$1")});
    if(P.some(function(w){return HARDK[w]&&w!==head&&RW.indexOf(w)<0}))return;
    var hiP=P.indexOf(head),pm=hiP>0?P[hiP-1]:"",hiI=I.indexOf(head),im=hiI>0?I[hiI-1]:"";
    if(!im||!KIND[im]){var pw=((/\(([^)]*)\)/.exec(raw)||[])[1]||"").split(/[^a-z]+/).filter(function(w){return KIND[w]});if(pw.length&&pw.indexOf(pm)<0)im=pw[0]}
    if(pm&&im&&pm!==im&&(!PWEAK[pm]||KIND[im])&&!PWEAK[im]&&KEQ[pm]!==im&&RW.indexOf(pm)<0&&P.indexOf(im)<0)return;
    if(im&&HARDK[im]&&P.indexOf(im)<0)return;
    var lastP=P[P.length-1];if(hiP>=0&&lastP!==head&&I.indexOf(lastP)<0&&!TAILOK[lastP]&&syn.indexOf(lastP)<0)return;
    var fxl=(String(it.name)+" "+String(it.size||"")).toLowerCase();
    if(/\bground\b/.test(rawNP)&&/\b(sticks?|whole)\b/.test(fxl)&&!/\bground (beef|pork|turkey|chicken|lamb|meat)/.test(rawNP))return;
    if(/\b(ground|dried|dry)\b/.test(rawNP)&&/\bfresh\b/.test(fxl)&&!/\bground (beef|pork|turkey|chicken|lamb|meat)/.test(rawNP))return;
    if(/\b(diced|crushed|canned|cans?|stewed|fire.roasted)\b/.test(rawNP.split(",")[0]+" "+String(ing.amt||"").toLowerCase())&&/\b(grape|cherry|roma|heirloom)\b/.test(fxl)&&!/\b(grape|cherry|roma|heirloom)\b/.test(raw))return;
    var core=I.filter(function(w){return !PWEAK[w]});var cm=core.filter(function(w){return P.indexOf(w)>=0||(w===head&&hd)}).length;var cov=core.length?cm/core.length:m/I.length;
    var hi=P.indexOf(head);if(hi>0&&PVAR[P[hi-1]]&&I.indexOf(P[hi-1])<0)cov=Math.min(cov,0.5);
    var fx=String(it.name)+" "+String(it.size||""),fi=String(ing.name)+" "+String(ing.amt||"");
    if((/\bcans?\b/i.test(fi)&&/\bdried\b/i.test(fx))||(/\bdried\b|\bdry\b/i.test(fi)&&/\bcan(ned)?\b/i.test(fx))||(/90.?second|instant|microwav|ready.?rice/i.test(fx)&&!/90.?second|instant|microwav|ready/i.test(fi)))cov=Math.min(cov,0.5);
    out.push({it:it,s:m/(I.length+P.length-m),cov:cov})});
  out.sort(function(a,b){return b.cov-a.cov||b.s-a.s||a.it.name.localeCompare(b.it.name)});return out}
function contCount(amt){var a=String(amt||"").replace(/^\s*about\s+/i,"").replace(/^\s*\d+\s+to\s+(\d+)/i,"$1");if(!/\b(cans?|blocks?|jars?|bottles?|box(es)?|bags?|packages?|packs?|pkg|pints?|heads?|bunch(es)?|loaf|loaves|cartons?|containers?|pouch(es)?|tubs?)\b/i.test(a))return 0;
  var m=a.match(/^\s*(\d+)?\s*(?:(\d+)\/(\d+))?/);var v=0;if(m){if(m[1])v+=+m[1];if(m[2]&&m[3])v+=(+m[2])/(+m[3])}return Math.max(1,Math.ceil(v||1))}

var api={isoD:isoD,localIso:localIso,satOf:satOf,addDays:addDays,rawWk:rawWk,wkOf:wkOf,weekKeys:weekKeys,curWk:curWk,mealsIn:mealsIn,
  toks:toks,ingClean:ingClean,candList:candList,coverage:coverage,contCount:contCount};
if(typeof module!=="undefined"&&module.exports)module.exports=api;
root.FMCore=api;
})(typeof window!=="undefined"?window:globalThis);
