import {test} from 'node:test';
import assert from 'node:assert/strict';
import {turns, pcm, session} from '../realtime.js';
import {explain} from '../ai.js';

const speech = new Float32Array(2400).fill(0.1);
const prefix = 'conversation.item.input_audio_transcription.';
test('24k mono PCM16, language hints and low delay', () => {
  assert.equal(Buffer.from(pcm([-1,0,1]), 'base64').toString('hex'),'00800000ff7f');
  const input = session({asrLanguage:'yue'}).audio.input;
  assert.equal(input.format.rate,24000);
  assert.equal(input.turn_detection,null);
  assert.deepEqual(input.transcription.languages,['yue']);
  assert.equal(input.transcription.delay,'low');
});
test('live text before commit, silence and out-of-order final results', () => {
  const lines=[], sent=[];
  const t=turns(e=>sent.push(e.type),()=>{
    const l={text:'',finish(){}};
    lines.push(l);
    return l;
  },()=>{},600);
  t.push(speech);
  assert.deepEqual(sent,['input_audio_buffer.append']);
  t.event({type:prefix+'delta',item_id:'a',delta:'建筑'});
  assert.equal(lines[0].text,'建筑');
  t.flush();
  t.event({type:'input_audio_buffer.committed',item_id:'a'});
  t.push(speech);
  for(let i=0;i<6;i++)t.push(new Float32Array(2400));
  assert.equal(sent.filter(x=>x.endsWith('commit')).length,2);
  t.event({type:'input_audio_buffer.committed',item_id:'b'});
  for(const id of ['b','a'])t.event({type:prefix+'completed',item_id:id,transcript:id});
  assert.deepEqual(lines.map(l=>l.text),['a','b']);
  assert.equal(t.pending.size,0);
});
test('web citations, alternative terms and detailed non-search explanations',async()=>{
  const calls=[];
  global.fetch=async(url,opt)=>{
    calls.push(JSON.parse(opt.body));
    return {ok:true,json:async()=>({output:[{type:'web_search_call'},{content:[{type:'output_text',
      text:'{"term":"拱","alts":["梁"],"more":"详细说明"}',
      annotations:[{type:'url_citation',url:'https://example.org'},{type:'url_citation',url:'javascript:bad'}]}]}]})};
  };
  const card=await explain({pair:'mock',llmProvider:'web'},{heard:'拱和梁'});
  assert.equal(card.sources.length,1);
  assert.equal(card.alts[0],'梁');
  assert.equal(calls[0].tools[0].type,'web_search');
  assert.equal((await explain({pair:'mock',llmProvider:'local'},{term:'梁',deep:true})).more,'详细说明');
  assert.equal(calls[1].tools,undefined);
  assert.match(calls[1].input,/梁/);
});
