// /links: the share sheet (copy, X, Telegram, WhatsApp, Facebook, LinkedIn, email, the phone's own sheet), the QR code
// download, the CA copy and the "is this link ours" check (js/official.js). No library: the QR is drawn in the page.
import "/js/i18n.js";
import { checkOfficial } from "/js/official.js";
const $=(s)=>document.querySelector(s), CA="0xaFe7689888198383ede618603B4a828eE7283E89", PAGE="https://miraifi.family/links", sheet=$("#sheet"), card=$("#card");
let now={u:PAGE,t:"Every official MIRAI link, on one page"}, tid;
const toast=(t)=>{const e=$("#toast"); (sheet.open?sheet:document.body).append(e); e.textContent=t; requestAnimationFrame(()=>e.classList.add("on")); clearTimeout(tid); tid=setTimeout(()=>e.classList.remove("on"),1700);};
const copy=async(t,say)=>{try{await navigator.clipboard.writeText(t);}catch{const a=document.createElement("textarea");a.value=t;(sheet.open?sheet:document.body).append(a);a.select();document.execCommand("copy");a.remove();} toast(say);};
const open=(d)=>{const one=Boolean(d); const u=one?new URL(d.share,"https://miraifi.family").href:PAGE;
  now=one?{u,t:`${d.name} · MIRAI`}:{u:PAGE,t:"Every official MIRAI link, on one page"};
  $("#sheetT").textContent=one?"Share this link":"Share MIRAI"; card.classList.toggle("one",one); card.children[0].src=`/img/links/${one?d.img:"face"}.webp`; card.children[1].textContent=one?d.name:"MIRAI";
  const s=u.replace(/^https:\/\//,""); card.children[2].textContent=s.length>40?new URL(u).host:s; $("#code").hidden=one; sheet.showModal(); sheet.scrollTop=0; $(".to").scrollLeft=0;};
$("#share").onclick=$("#scan").onclick=()=>open(); document.querySelectorAll("[data-share]").forEach((b)=>b.onclick=()=>open(b.dataset));
$("#close").onclick=()=>sheet.close(); sheet.addEventListener("click",(e)=>{if(e.target===sheet)sheet.close();});
$("#ca").onclick=async(e)=>{const b=e.currentTarget;await copy(CA,"Contract address copied");b.classList.add("ok");setTimeout(()=>b.classList.remove("ok"),1700);};
if(navigator.share) $('[data-to="more"]').hidden=false;
const W={x:(u,t)=>`https://x.com/intent/post?text=${t}&url=${u}`,tg:(u,t)=>`https://t.me/share/url?url=${u}&text=${t}`,wa:(u,t)=>`https://wa.me/?text=${t}%20${u}`,fb:(u)=>`https://www.facebook.com/sharer/sharer.php?u=${u}`,li:(u)=>`https://www.linkedin.com/sharing/share-offsite/?url=${u}`,mail:(u,t)=>`mailto:?subject=${t}&body=${u}`};
document.querySelectorAll("[data-to]").forEach((b)=>b.onclick=()=>{const k=b.dataset.to; if(k==="copy")return copy(now.u,"Link copied"); if(k==="more")return navigator.share({title:"MIRAI",text:now.t,url:now.u}).catch(()=>{});
  const h=W[k](encodeURIComponent(now.u),encodeURIComponent(now.t)); k==="mail"?location.href=h:window.open(h,"_blank","noopener");});
$("#save").onclick=()=>{const v=$("#code .qr").cloneNode(true), n=33, m=4, s=1184; v.setAttribute("xmlns","http://www.w3.org/2000/svg"); v.setAttribute("viewBox",`${-m} ${-m} ${n+2*m} ${n+2*m}`); v.setAttribute("width",s); v.setAttribute("height",s); v.style.color="#17180f";
  const i=new Image(); i.onload=()=>{const c=document.createElement("canvas"); c.width=c.height=s; const x=c.getContext("2d"); x.fillStyle="#f5f2ea"; x.fillRect(0,0,s,s); x.drawImage(i,0,0,s,s); const a=document.createElement("a"); a.download="mirai-links-qr.png"; a.href=c.toDataURL("image/png"); a.click(); toast("Code saved");}; i.src="data:image/svg+xml;charset=utf-8,"+encodeURIComponent(new XMLSerializer().serializeToString(v));};
$("#chk").onsubmit=(e)=>{e.preventDefault(); const v=checkOfficial($("#in").value,{ca:CA}), r=$("#res"); r.hidden=!v; if(!v)return $("#in").focus(); r.className="res "+v.verdict; r.replaceChildren(Object.assign(document.createElement("b"),{textContent:v.title}),Object.assign(document.createElement("span"),{textContent:v.text.replace("{host}",v.host)}));};
