import test from 'node:test';
import { bindFixtureModels, fixtureGateway } from './fixtures/model-api/consumer.mjs';
import assert from 'node:assert/strict';
import { createExecutionCoreApi } from '../js/features/execution/execution-core.js';
import { createWorkflowRunnerApi } from '../js/features/execution/workflow-runner.js';
import { registerProtocol } from '../js/features/execution/protocols/index.js';
import { GoogleProtocol } from '../js/features/execution/protocols/google.js';
import { registerPromptImageMention } from '../js/nodes/prompt-image-mentions.js';
import { createReferenceImageCatalog } from '../js/features/media/reference-image-catalog.js';

const noop=()=>{};
const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=';
const registerCapacity=capacity=>registerProtocol({...GoogleProtocol,
 parameters:{...GoogleProtocol.parameters,referenceImages:{...GoogleProtocol.parameters.referenceImages,portCount:capacity}}});
const element=()=>({style:{},dataset:{},classList:{add:noop,remove:noop,toggle:noop,contains:()=>false},querySelector:()=>null,querySelectorAll:()=>[],getBoundingClientRect:()=>({width:240}),setAttribute:noop,removeAttribute:noop});

function references(body) {
    return body.contents[0].parts.filter(part => part.inlineData).map(({ inlineData }) => `data:${inlineData.mimeType};base64,${inlineData.data}`);
}
function textPrompt(body) {
    return body.contents[0].parts.find(part => part.text)?.text;
}

function fixture() {
 registerCapacity(70);
 const images=Array.from({length:65},(_,index)=>`data:image/png;base64,${Buffer.from(`original-${index}`).toString('base64')}`);
 const source=(id,values)=>({id,type:'ImagePreview',enabled:true,data:{imageList:values,mediaAssetKeys:values.map((_value,index)=>`media:${id}-${index}`),imageCount:values.length},el:element()});
 const first=source('first',images.slice(0,33)),second=source('second',images.slice(33));
 const target={id:'target',type:'ImageGenerate',enabled:true,apiConfigId:'image',providerId:'provider',data:{prompt:'full ordered originals',resolution:'auto',generationCount:1},el:element()};
 const connections=[{id:'second-edge',type:'image',order:1,from:{nodeId:second.id,port:'image'},to:{nodeId:target.id,port:'referenceImages'},extension:{keep:'second'}},
  {id:'first-edge',type:'image',order:0,from:{nodeId:first.id,port:'image'},to:{nodeId:target.id,port:'referenceImages'},extension:{keep:'first'}}];
 const state={nodes:new Map([first,second,target].map(node=>[node.id,node])),connections,selectedNodes:new Set([target.id]),canvas:{zoom:1,x:0,y:0},requestTimeoutEnabled:false,
  models:[{id:'image',modelId:'controlled-image',name:'wide image',protocol:'google',providerIds:['provider'],taskType:'image'}],providers:[{id:'provider',name:'fixture',endpoint:'https://controlled.test/v1',apikey:'fixture-key'}]};
 bindFixtureModels(state);
 const documentRef={getElementById:id=>id==='target-apiconfig'?{value:'image'}:id==='target-provider'?{value:'provider'}:id==='target-prompt'?{value:target.promptDraft ?? 'full ordered originals'}:null,
  querySelectorAll:()=>[],defaultView:{requestAnimationFrame:callback=>callback()}};
 const requests=[];
 const referenceImageCatalog=createReferenceImageCatalog({state,
  getHistoryMetadata:async()=>[{id:1,fileVersion:'v1',name:'Imported scene'}],
  getHistoryEntry:async()=>({image:`data:image/png;base64,${png}`,fileVersion:'v1'})});
 const core=createExecutionCoreApi({state,nodeConfigs:{},documentRef,windowRef:{requestAnimationFrame:callback=>callback()},
  referenceImageCatalog,
  fetchRef:fixtureGateway(state.models, async (_url, options) => {
       requests.push(JSON.parse(options.body));
       return Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: png } }] } }] });
   }, state.providers),
  getProxyHeaders:()=>({}),showToast:noop,addLog:noop,logRequestToPanel:noop,recordNodeRequest:noop,saveHistoryEntry:async()=>true,
  refreshDependentImageResizePreviews:async()=>{},fitNodeToContent:noop,scheduleSave:noop,getAbortMessage:()=>''});
 const runner=createWorkflowRunnerApi({state,nodeConfigs:{ImageGenerate:{title:'image',outputs:[{name:'image',type:'image'}]}},documentRef,confirmRef:()=>true,
  normalizeRunOptions:core.normalizeRunOptions,resolveExecutionPlan:core.resolveExecutionPlan,getCachedOutputValue:core.getCachedOutputValue,executeNode:core.executeNode,
  showToast:noop,addLog:noop,scheduleSave:noop,updatePortStyles:noop,getAbortMessage:()=>'',playNotificationSound:noop});
 return {core,runner,state,target,first,second,images,requests,referenceImageCatalog};
}

test('cached request preview collects all 65 originals for a capacity-70 image protocol and validates smaller real capacity',()=>{
 const {core,state,target,images}=fixture(),connections=structuredClone(state.connections);
 assert.deepEqual(references(core.buildNodeRequestPreview(target.id).requestBody),images);
 registerCapacity(64);
 assert.throws(()=>core.buildNodeRequestPreview(target.id),/64.*65/);
 assert.deepEqual(state.connections,connections);
});

test('prompt mentions send history originals alongside ordered connected images and reuse the existing position of an upstream image', async () => {
    const { core, runner, state, target, first, images, requests, referenceImageCatalog } = fixture();
    const connections = structuredClone(state.connections);
    first.data.imageList[28] = first.data.imageList[3];
    images[28] = images[3];
    const selectedSlot = referenceImageCatalog.getUpstream(target.id)[28];
    const historyItem = (await referenceImageCatalog.getScene()).find(item => item.kind === 'history');
    const query = '@图片29';
    const upstream = registerPromptImageMention(target, selectedSlot, query, { start: 0, end: query.length });
    const history = registerPromptImageMention(target, historyItem, '@', { start: 0, end: 1 });
    assert.equal(upstream, '@图片29');
    target.promptDraft = `构图参照${upstream}，配色参照${history}`;

    const preview = await core.buildNodeRequestPreview(target.id);
    assert.equal(textPrompt(preview.requestBody), '构图参照参考图 29，配色参照参考图 66');
    assert.deepEqual(references(preview.requestBody), [...images, `data:image/png;base64,${png}`]);
    await runner.runWorkflow({ mode: 'selected-only', selectedNodeIds: [target.id] });
    assert.equal(textPrompt(requests[0]), textPrompt(preview.requestBody));
    assert.deepEqual(references(requests[0]), references(preview.requestBody));
    assert.deepEqual(state.connections, connections);
    assert.equal(target.data.imagePromptMentions.length, 2);

    first.data.imageList[28] = 'data:image/png;base64,UkVHRU5FUkFURUQ=';
    first.data.mediaAssetKeys[28] = 'media:regenerated';
    const regenerated = await core.buildNodeRequestPreview(target.id);
    assert.equal(textPrompt(regenerated.requestBody), textPrompt(preview.requestBody));
    assert.equal(references(regenerated.requestBody)[28], first.data.imageList[28]);

    state.connections = state.connections.filter(connection => connection.id !== selectedSlot.connectionId);
    await assert.rejects(core.buildNodeRequestPreview(target.id), /无法读取 @图片29/);
});

test('execution keeps the selected scene original when another node changes after the run starts', async () => {
    const { core, state, target, first, requests, referenceImageCatalog } = fixture();
    state.connections = [];
    const image = 'data:image/png;base64,QUJD';
    first.data = { image: image, imageCount: 1 };
    const candidate = referenceImageCatalog.getCanvas().find(item => item.sourceNodeId === first.id);
    const token = registerPromptImageMention(target, candidate, '@', { start: 0, end: 1 });
    target.promptDraft = `沿用 ${token}`;

    const signal = new AbortController().signal;
    await core.captureSceneReferenceImages({ mode: 'all', executionOrder: [first.id, target.id] }, signal);
    first.data.image = 'data:image/png;base64,REVG';
    await core.executeNode(target, {}, signal);
    assert.deepEqual(references(requests[0]), [image]);
    assert.equal(textPrompt(requests[0]), '沿用 参考图 1');
    await assert.rejects(core.buildNodeRequestPreview(target.id), /无法读取 @图片1/);
});

test('the public workflow runner sends the complete ordered 65-image input to the controlled provider and preserves rejected graphs',async()=>{
 const {runner,state,target,first,second,images,requests}=fixture(),connections=structuredClone(state.connections);
 const run=()=>runner.runWorkflow({mode:'selected-only',selectedNodeIds:[target.id]});
 const result=await run();
 assert.equal(result.reason,'finished',target.executionFailure?.message);
 assert.equal(target.isFailed,false,target.executionFailure?.message);
 assert.equal(requests.length,1,target.executionFailure?.message);
 assert.deepEqual(references(requests[0]),images);
 assert.deepEqual(first.data.imageList,images.slice(0,33));assert.deepEqual(second.data.imageList,images.slice(33));
 assert.deepEqual(state.connections,connections);
 registerCapacity(64);requests.length=0;
 await run();
 assert.equal(requests.length,0);
 assert.match(target.executionFailure?.message||'',/64.*65/);
 assert.deepEqual(state.connections,connections);
 assert.deepEqual([...first.data.imageList,...second.data.imageList],images);
});

test('request preview and current-only generation reject an empty reference source while excluding disabled sources',async()=>{
 const {core,runner,state,target,first,second,images,requests}=fixture(),connections=structuredClone(state.connections);
 second.data={};
 assert.throws(()=>core.buildNodeRequestPreview(target.id),/参考图输入.*未读取到图片数据/);
 await runner.runWorkflow({mode:'selected-only',selectedNodeIds:[target.id]});
 assert.equal(requests.length,0,'a populated shared reference port must not hide a missing connected source');
 assert.equal(target.isFailed,true);
 assert.match(target.executionFailure?.message||'',/参考图输入.*未读取到图片数据/);
 assert.deepEqual(first.data.imageList,images.slice(0,33));
 assert.deepEqual(second.data,{});
 assert.deepEqual(state.connections,connections);
 second.enabled=false;
 assert.deepEqual(references(core.buildNodeRequestPreview(target.id).requestBody),images.slice(0,33));
});

test('a prompt image cannot hide an incomplete connected reference batch in the request preview', async () => {
    const { core, runner, target, second, requests, referenceImageCatalog } = fixture();
    second.data.imageList.pop();
    const historyItem = (await referenceImageCatalog.getScene()).find(item => item.kind === 'history');
    const history = registerPromptImageMention(target, historyItem, '@', { start: 0, end: 1 });
    target.promptDraft = `配色参照${history}`;

    await assert.rejects(async () => core.buildNodeRequestPreview(target.id), /读取批次不完整/);
    await assert.rejects(runner.runWorkflow({ mode: 'selected-only', selectedNodeIds: [target.id] }), /原图缺失/);
    assert.equal(requests.length, 0);
});

for(const type of ['VideoGenerate','TextChat']) test(`${type} retains its existing aggregation limit in cached preview and public workflow execution`,async()=>{
 const {core,runner,target,requests,state}=fixture(),connections=structuredClone(state.connections);target.type=type;
 state.models = [{ id:'image', modelId:'controlled', taskType:type==='VideoGenerate'?'video':'chat',
     protocol:type==='VideoGenerate'?'veo-openai':'openai', providerIds:['provider'] }];
 bindFixtureModels(state);
 assert.throws(()=>core.buildNodeRequestPreview(target.id),/最多接收 64 张/);
 await runner.runWorkflow({mode:'selected-only',selectedNodeIds:[target.id]});
 assert.match(target.executionFailure?.message||'',/最多接收 64 张/);
 assert.equal(requests.length,0);assert.deepEqual(state.connections,connections);
});
