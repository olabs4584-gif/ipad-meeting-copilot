import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

test('query during speech freezes the turn, keeps listening and releases mic on stop', async()=>{
  const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
  const element=()=>({style:{},children:[],append(...nodes){this.children.push(...nodes)},replaceChildren(){this.children=[]}});
  const ui=Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(m=>[m[1],element()]));
  global.document={getElementById:id=>ui[id],createElement:element,addEventListener(){}};
  global.sessionStorage={getItem:()=>'pair'};
  let processor,ws,stopped=false,query;
  const track={stop(){stopped=true}};
  navigator.mediaDevices={getUserMedia:async()=>({getTracks:()=>[track],getAudioTracks:()=>[track]})};
  const node={connect(){},disconnect(){}};
  global.window={AudioContext:class{
    sampleRate=24000;
    resume(){}
    async close(){}
    createMediaStreamSource(){return node}
    createScriptProcessor(){return processor={...node}}
  }};
  global.WebSocket=class{
    readyState=1;
    constructor(){ws=this;queueMicrotask(()=>this.onopen())}
    send(data){if(JSON.parse(data).type==='session.update')this.emit('session.updated')}
    emit(type,item_id,extra){this.onmessage({data:JSON.stringify({type,item_id,...extra})})}
    close(){this.readyState=3}
  };
  global.fetch=async(url,opts)=>{
    if(url.endsWith('responses'))query=JSON.parse(opts.body).input;
    return {ok:true,json:async()=>({value:'short',output:[{content:[{type:'output_text',text:'{"term":"拱"}'}]}]})};
  };
  await import('../app.js');
  await ui.go.onclick();
  const talk=()=>processor.onaudioprocess({inputBuffer:{getChannelData:()=>new Float32Array(2048).fill(0.1)}});
  const prefix='conversation.item.input_audio_transcription.';
  talk();
  ws.emit(prefix+'delta','1',{delta:'拱'});
  assert.equal(ui.heard.children.at(-1).textContent,'拱…');
  const pending=ui.go.onclick();
  ws.emit('input_audio_buffer.committed','1');
  talk();
  ws.emit(prefix+'delta','2',{delta:'玻璃'});
  ws.emit(prefix+'completed','1',{transcript:'拱券'});
  await pending;
  assert.match(query,/拱券/);
  assert.doesNotMatch(query,/玻璃/);
  ui.stop.onclick();
  assert.ok(stopped);
  ws.emit('input_audio_buffer.committed','2');
  ws.emit(prefix+'completed','2',{transcript:'玻璃'});
  assert.equal(ws.readyState,3);
});

test('standalone settings, captions and search use OpenAI directly without persisting the key',async()=>{
  const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
  const ui=Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(m=>[m[1],{value:'',style:{},children:[],append(){},replaceChildren(){}}]));
  document.getElementById=id=>ui[id];
  ui.settings.showModal=()=>{ui.settings.open=true};
  ui.settings.close=()=>{ui.settings.open=false;ui.settings.onclose()};
  const writes=[],urls=[];
  global.localStorage=global.sessionStorage={getItem:()=>null,setItem:(k,v)=>writes.push([k,v])};
  global.fetch=async(url,options)=>{
    assert.equal(options.headers.Authorization,'Bearer sk-test-only');
    assert.equal(options.redirect,'error');
    urls.push(url);
    return {ok:true,json:async()=>({value:'short',output:[{content:[{type:'output_text',text:'{"term":"梁"}'}]}]})};
  };
  global.WebSocket=class{
    readyState=1;
    constructor(url,protocols){
      assert.equal(protocols[1],'openai-insecure-api-key.short');
      queueMicrotask(()=>this.onopen());
    }
    send(){this.onmessage({data:'{"type":"session.updated"}'})}
    close(){}
  };
  await import('../app.js?direct');
  await ui.go.onclick();
  assert.equal(ui.mode.value,'direct');
  ui.openaiKey.value='sk-test-only';
  await ui.tryKey.onclick();
  ui.form.onsubmit({preventDefault(){}});
  assert.equal(ui.openaiKey.value,'');
  await ui.go.onclick();
  assert.equal(ui.go.textContent,'查这段');
  ui.q.value='梁';
  ui.q.blur=()=>{};
  ui.ask.onsubmit({preventDefault(){}});
  await new Promise(r=>setImmediate(r));
  assert.deepEqual(urls,['realtime/client_secrets','realtime/client_secrets','responses'].map(path=>'https://api.openai.com/v1/'+path));
  assert.doesNotMatch(JSON.stringify(writes),/sk-test-only/);
  ui.forget.onclick();
  assert.equal(ui.go.textContent,'开始听');
});

test('explicitly remember a key, reload, opt out, forget and report storage errors',async()=>{
  const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
  const ui=Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(m=>[m[1],{value:'',append(){},replaceChildren(){}}]));
  global.document={getElementById:id=>ui[id],createElement:()=>({append(){}}),addEventListener(){}};
  ui.settings.showModal=()=>{ui.settings.open=true};
  ui.settings.close=()=>{ui.settings.open=false;ui.settings.onclose()};
  const data=new Map();
  global.sessionStorage={getItem:()=>null,setItem(){},removeItem(){}};
  global.localStorage={getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)};
  const submit=()=>ui.form.onsubmit({preventDefault(){}});
  await import('../app.js?first');
  ui.open.onclick();
  assert.equal(ui.remember.checked,false);
  ui.openaiKey.value='sk-fake';
  ui.remember.checked=true;
  submit();
  assert.doesNotMatch(data.get('mc_live_settings_v1'),/sk-fake/);
  await import('../app.js?reload');
  ui.open.onclick();
  assert.equal(ui.openaiKey.value,'sk-fake');
  assert.equal(ui.remember.checked,true);
  ui.remember.checked=false;
  submit();
  await import('../app.js?again');
  ui.open.onclick();
  assert.equal(ui.openaiKey.value,'');
  ui.openaiKey.value='sk-other';
  ui.remember.checked=true;
  submit();
  ui.open.onclick();
  ui.forget.onclick();
  assert.equal(ui.openaiKey.value,'');
  assert.doesNotMatch(JSON.stringify([...data]),/sk-other/);
  localStorage.setItem=()=>{throw Error('quota')};
  ui.openaiKey.value='sk-other';
  ui.remember.checked=true;
  submit();
  assert.match(ui.msg.textContent,/保存失败/);
});
