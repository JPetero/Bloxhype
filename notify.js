/* Bloxhype sounds, toasts, desktop alerts and theme. No audio files: tones are synthesized. */
(function(){
let ctx=null;
const ac=()=>{if(!ctx){const A=window.AudioContext||window.webkitAudioContext;if(!A)return null;ctx=new A()}if(ctx.state==='suspended')ctx.resume();return ctx};
addEventListener('pointerdown',()=>ac(),{once:true});
const get=(k,d)=>{try{const v=localStorage.getItem(k);return v===null?d:v}catch(e){return d}};
const set=(k,v)=>{try{localStorage.setItem(k,v)}catch(e){}};

// note(freq, start offset s, length s, type, gain)
function play(notes){
  if(get('bh-snd','on')!=='on')return;const c=ac();if(!c)return;
  const vol=+get('bh-vol','0.6');const t0=c.currentTime+.02;
  notes.forEach(([f,at,len,type='sine',g=.25,f2])=>{
    const o=c.createOscillator(),a=c.createGain();o.type=type;o.frequency.setValueAtTime(f,t0+at);
    if(f2)o.frequency.exponentialRampToValueAtTime(f2,t0+at+len);
    a.gain.setValueAtTime(0,t0+at);a.gain.linearRampToValueAtTime(g*vol,t0+at+.012);a.gain.exponentialRampToValueAtTime(.0001,t0+at+len);
    o.connect(a).connect(c.destination);o.start(t0+at);o.stop(t0+at+len+.05);
  });
}
const SOUNDS={
  order:  ()=>play([[784,0,.35,'triangle',.22],[988,.11,.35,'triangle',.22],[1319,.22,.6,'triangle',.24],[1976,.22,.5,'sine',.06]]), // bright rising chime: new order
  message:()=>play([[1047,0,.22,'sine',.26],[1568,.09,.4,'sine',.2]]),                                        // two-note ding: customer message
  reply:  ()=>play([[880,0,.25,'sine',.22],[1175,.1,.45,'sine',.2]]),                                          // warm ding: staff replied (customer page)
  sent:   ()=>play([[600,0,.12,'sine',.16,1200]]),                                                            // quick swoosh-up: sent
  status: ()=>play([[1320,0,.07,'square',.06],[1760,.07,.1,'square',.06]]),                                   // tick-tick: status moved
  login:  ()=>play([[523,0,.3,'triangle',.18],[659,.08,.3,'triangle',.18],[784,.16,.5,'triangle',.2]]),        // welcome
  error:  ()=>play([[220,0,.25,'sawtooth',.08,180]])
};
const sound=k=>{try{SOUNDS[k]&&SOUNDS[k]()}catch(e){}};

function toast(title,body,color,onclick){
  let w=document.querySelector('.toasts');if(!w){w=document.createElement('div');w.className='toasts';w.setAttribute('role','status');document.body.appendChild(w)}
  const t=document.createElement('div');t.className='tst';if(color)t.style.setProperty('--c',color);
  t.innerHTML=`<b></b><span></span>`;t.firstChild.textContent=title;t.lastChild.textContent=body||'';
  const close=()=>{t.classList.add('out');setTimeout(()=>t.remove(),300)};
  t.onclick=()=>{close();onclick&&onclick()};w.appendChild(t);setTimeout(close,5200);
  while(w.children.length>4)w.firstChild.remove();
}
function desktop(title,body,onclick){
  if(!('Notification' in window)||Notification.permission!=='granted'||!document.hidden||get('bh-desk','on')!=='on')return;
  try{const n=new Notification(title,{body,icon:'images/game-mm2.jpg',tag:title});n.onclick=()=>{focus();n.close();onclick&&onclick()}}catch(e){}
}
const askDesktop=async()=>{if(!('Notification' in window))return'unsupported';if(Notification.permission==='default')await Notification.requestPermission();return Notification.permission};

const THEMES=['jet','ivory','lavender'];
const theme=t=>{if(t){set('bh-theme',t)}t=get('bh-theme','jet');document.documentElement.dataset.theme=t;return t};
theme();

let baseTitle=document.title;
const badge=n=>{document.title=(n>0?`(${n}) `:'')+baseTitle};

window.BHN={sound,toast,desktop,askDesktop,theme,THEMES,badge,get,set};
})();
