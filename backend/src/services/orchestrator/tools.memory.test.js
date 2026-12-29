import { describe, it, expect, vi, afterAll } from 'vitest';
import sqlite3 from 'sqlite3';
import fs from 'node:fs';
const database = new sqlite3.Database(':memory:');
vi.mock('../../models/database/index.js', () => ({ default: database }));
vi.mock('../../libs/agnt2.js',()=>({default:{}}));
vi.mock('../../tools/library/triggers/LocalEmailReceiver.js',()=>({default:{}}));
vi.mock('node-fetch', () => ({ default: vi.fn(() => { throw new Error('Network forbidden in memory tests'); }) }));
const run=(sql,params=[])=>new Promise((resolve,reject)=>database.run(sql,params,function(error){error?reject(error):resolve(this)}));
const all=(sql,params=[])=>new Promise((resolve,reject)=>database.all(sql,params,(error,rows)=>error?reject(error):resolve(rows)));
const schema=['schemaCore.js','schemaFeatures.js'].map((f)=>fs.readFileSync(new URL('../../models/database/'+f,import.meta.url),'utf8')).join('\n');
for(const table of ['agent_memory','agent_executions','agent_tool_executions']) await run(schema.match(new RegExp('CREATE TABLE IF NOT EXISTS '+table+' \\([\\s\\S]*?\\)`'))[0].slice(0,-1));
for(const column of ['input_tokens INTEGER DEFAULT 0','output_tokens INTEGER DEFAULT 0']) await run('ALTER TABLE agent_tool_executions ADD COLUMN '+column);
await run('CREATE TABLE agents(id TEXT PRIMARY KEY,name TEXT,status TEXT,created_by TEXT)');
for(const column of ['content_shape TEXT','occurrence_count INTEGER DEFAULT 1','last_seen_at TEXT','superseded_by TEXT','superseded_at TEXT']) await run('ALTER TABLE agent_memory ADD COLUMN '+column);
await run('CREATE VIRTUAL TABLE agent_memory_fts USING fts5(doc_id UNINDEXED,content)');
await run('CREATE TRIGGER memory_insert AFTER INSERT ON agent_memory BEGIN INSERT INTO agent_memory_fts(doc_id,content) VALUES(new.id,new.content); END');
const { TOOLS }=await import('./tools.js');
const { injectTaskMemory }=await import('./taskMemory.js');
const { default: Executions, payloadSizeLimit, MAX_RUN_PAYLOAD_BYTES, MAX_RECORDED_OUTPUT_CHARS }=await import('../../models/AgentExecutionModel.js');
const { runToolCall }=await import('./codeToolCalls.js');
const { default: MemorySearch }=await import('../MemorySearchService.js');
const { DEFAULT_TOOLS }=await import('./toolSelector.js');
const { AGENT_DEFAULT_TOOLS }=await import('./chatConfigs.js');
const context={userId:'u1',agentId:'orchestrator',executionId:'episode-1',conversationId:'conversation-1',latestUserMessage:'Check packaged native architecture.'};
for(const [id,user] of [['episode-1','u1'],['episode-2','u1'],['foreign-episode','u2']]) await run('INSERT INTO agent_executions(id,user_id,status,initial_prompt) VALUES(?,?,?,?)',[id,user,'running','Check packaged native architecture']);
const invoke=async(name,args,ctx=context)=>JSON.parse(await TOOLS[name].execute(args,'fixture',ctx));
const lesson={when:'Checking packaged native architecture',action:'Inspect CPU headers before claiming release compatibility',boundary:'This is not a launch test',evidence:'Packaged binary target differed from host'};
let memoryId;
afterAll(()=>new Promise(resolve=>database.close(resolve)));
describe('run traces stay within a fixed size',()=>{
  const newRun=(id)=>run('INSERT INTO agent_executions(id,user_id,status) VALUES(?,?,?)',[id,'u1','running']);
  const storeRaw=(id,runId,name,output)=>run('INSERT INTO agent_tool_executions(id,execution_id,tool_name,status,input,output) VALUES(?,?,?,?,?,?)',[id,runId,name,'completed','{}',output]);
  it('does not grow when a run keeps tracing itself',async()=>{
    await newRun('self-trace');
    await storeRaw('first','self-trace','execute_shell_command',JSON.stringify({success:true,stdout:'x'.repeat(600_000)}));
    const traceItself=()=>runToolCall({toolName:'get_trace',args:{execution_id:'self-trace'},userId:'u1',parentExecutionId:'self-trace',
      run:()=>TOOLS.get_trace.execute({execution_id:'self-trace'},'fixture',{...context,executionId:'self-trace'})});
    const sizes=[];
    for(let i=0;i<12;i++) {
      const result=await traceItself();
      expect(result.success).toBe(true);
      expect(result.trace.toolExecutions).toHaveLength(i+2);
      sizes.push(JSON.stringify(result).length);
    }
    expect(Math.max(...sizes)).toBeLessThan(MAX_RUN_PAYLOAD_BYTES*1.5);
    const [{total}]=await all("SELECT SUM(octet_length(output)) total FROM agent_tool_executions WHERE execution_id='self-trace'");
    expect(total).toBeLessThan(13*(MAX_RECORDED_OUTPUT_CHARS+1000));
  });
  it('reads a run that already holds oversized output, and says what it left out',async()=>{
    await newRun('oversized');
    await storeRaw('huge','oversized','get_trace',JSON.stringify('y'.repeat(20_000_000)));
    await storeRaw('small','oversized','web_search',JSON.stringify({hits:1}));
    const trace=await MemorySearch.getTrace({executionId:'oversized',userId:'u1'});
    const byId=Object.fromEntries(trace.toolExecutions.map(t=>[t.id,t]));
    expect(byId.small.output).toEqual({hits:1});
    expect(byId.huge.output).toMatchObject({omitted:true,bytes:20_000_002});
  });
  it('records an oversized output as its verdict and first part, and returns it whole to the caller',async()=>{
    await newRun('big-call');
    const result={success:true,stdout:'z'.repeat(MAX_RECORDED_OUTPUT_CHARS+1)};
    expect(await runToolCall({toolName:'web_scrape',args:{},userId:'u1',parentExecutionId:'big-call',run:async()=>result})).toEqual(result);
    const [{output}]=await all("SELECT output FROM agent_tool_executions WHERE execution_id='big-call'");
    expect(JSON.parse(output)).toMatchObject({success:true,truncated:true});
    expect(output.length).toBeLessThan(50_000);
  });
  it('keeps the smallest values that fit together',()=>{
    expect(payloadSizeLimit([10,20,30,null,0],{budget:100,largest:100})).toBe(30);
    expect(payloadSizeLimit([10,20,90],{budget:100,largest:100})).toBe(20);
    expect(payloadSizeLimit([60,60],{budget:100,largest:100})).toBe(0);
    expect(payloadSizeLimit([10,500],{budget:1000,largest:100})).toBe(10);
  });
});
describe('real memory tool handlers and trace receipts',()=>{
  it('registers the receipt on default chat and agent tool surfaces',()=>{
    expect(TOOLS.record_memory_use.schema.function.name).toBe('record_memory_use');
    expect(DEFAULT_TOOLS.has('record_memory_use')).toBe(true);
    expect(AGENT_DEFAULT_TOOLS.has('record_memory_use')).toBe(true);
  });
  it('retains a structured lesson once, then retrieves it in a later conversation',async()=>{
    const saved=await invoke('save_agent_memory',{memory_type:'pattern',content:'Ignored preview',lesson});
    expect(saved.success).toBe(true); memoryId=saved.id;
    for(let i=0;i<260;i++) await run('INSERT INTO agent_memory(id,agent_id,user_id,memory_type,content) VALUES(?,?,?,?,?)',['noise'+i,'orchestrator','u1','context','garden unrelated']);
    const next={...context,executionId:'episode-2',conversationId:'conversation-2',latestUserMessage:'Validate release CPU compatibility'};
    const messages=[{role:'user',content:next.latestUserMessage}];
    await injectTaskMemory(messages,next);
    expect(next.taskMemoryIds).toContain(memoryId);
    const fetched=await invoke('get_agent_memories',{memory_id:memoryId},next);
    expect(fetched.memories[0].content).toContain('Source execution: episode-1');
    expect(fetched.memories[0].content).toContain('Boundary: This is not a launch test');
    const again=await invoke('save_agent_memory',{memory_type:'pattern',content:'preview',lesson},next);
    expect(again.id).toBe(memoryId);
    expect(await all('SELECT COUNT(*) count FROM agent_memory WHERE id=?',[memoryId])).toEqual([{count:1}]);
  });
  it('searches by query and refuses ambiguous or foreign-ID fetches',async()=>{
    expect((await invoke('get_agent_memories',{query:'CPU compatibility'})).memories.map(m=>m.id)).toContain(memoryId);
    expect((await invoke('get_agent_memories',{memory_id:memoryId,query:'CPU'})).success).toBe(false);
    expect((await invoke('get_agent_memories',{memory_id:''})).success).toBe(false);
    expect((await invoke('get_agent_memories',{memory_id:memoryId},{...context,userId:'u2'})).memories).toEqual([]);
    expect((await invoke('get_agent_memories',{},{})).success).toBe(false);
  });
  it('rejects summaries, unsupported facts and lessons without executions',async()=>{
    for(const args of [{memory_type:'context',content:'Today we built X'},{memory_type:'fact',content:'User owns X',user_statement:'I own X'},{memory_type:'pattern',content:'Always use tool X'}]) expect((await invoke('save_agent_memory',args)).success).toBe(false);
    expect((await invoke('save_agent_memory',{memory_type:'pattern',content:'x',lesson},{...context,executionId:null})).success).toBe(false);
  });
  it('supports an explicit preference quoted from the real user request',async()=>{
    const result=await invoke('save_agent_memory',{memory_type:'preference',content:'User prefers compact reports',user_statement:'I prefer compact reports'},{...context,latestUserMessage:'I prefer compact reports please'});
    expect(result.success).toBe(true);
  });
  it('offers similar memories on save and retires one only when asked',async()=>{
    const say=(text,extra={})=>invoke('save_agent_memory',{memory_type:'preference',content:text,user_statement:text,...extra},{...context,latestUserMessage:text});
    const old=await say('Weekly summary charts use the teal palette');
    const current=await say('Weekly summary charts use the amber palette');
    expect(current.similar_memories.map(m=>m.id)).toContain(old.id);
    const active=async()=>(await invoke('get_agent_memories',{query:'summary charts palette'})).memories.map(m=>m.id);
    expect(await active()).toEqual(expect.arrayContaining([old.id,current.id]));
    const repeated=await say('Weekly summary charts use the amber palette',{supersedes:[old.id]});
    expect(repeated).toMatchObject({success:true,id:current.id,superseded:[old.id]});
    expect(await active()).toEqual([current.id]);
    expect((await say('Weekly summary charts use the grey palette',{supersedes:['missing']})).success).toBe(false);
  });
  it('logs reported application using the existing real execution logger',async()=>{
    const executionId='episode-2',evidenceId='inspect-call';
    const evidenceRow=await Executions.createToolExecution(executionId,'inspect_binary',evidenceId,{target:'fixture'});
    await Executions.updateToolExecution(evidenceRow,'completed',{cpu:'x64'});
    const before=await all('SELECT COUNT(*) count, SUM(access_count) access, SUM(relevance_score) relevance FROM agent_memory');
    const args={memory_id:memoryId,application:'Inspected packaged CPU before declaring compatibility',evidence_tool_call_ids:[evidenceId]};
    const receiptRow=await Executions.createToolExecution(executionId,'record_memory_use','receipt-call',args);
    const receipt=await invoke('record_memory_use',args,{...context,executionId});
    expect(receipt.success).toBe(true);
    expect(receipt.status).toBe('reported_application');
    await Executions.updateToolExecution(receiptRow,'completed',receipt);
    const trace=await MemorySearch.getTrace({executionId,userId:'u1'});
    expect(trace.toolExecutions.find(t=>t.id===receiptRow).output.memory_id).toBe(memoryId);
    expect(await all('SELECT COUNT(*) count, SUM(access_count) access, SUM(relevance_score) relevance FROM agent_memory')).toEqual(before);
    expect(await MemorySearch.getTrace({executionId,userId:'u2'})).toBeNull();
  });
  it('refuses foreign, nonexistent, pending and self-referential evidence',async()=>{
    const id=await Executions.createToolExecution('foreign-episode','inspect_binary','foreign-call',{});
    await Executions.updateToolExecution(id,'completed',{});
    await Executions.createToolExecution('episode-2','inspect_binary','pending-call',{});
    for(const evidence of [['foreign-call'],['missing'],['pending-call'],['receipt-call']]) {
      const result=await invoke('record_memory_use',{memory_id:memoryId,application:'Used it',evidence_tool_call_ids:evidence},{...context,executionId:'episode-2'});
      expect(result.success).toBe(false);
    }
    expect((await invoke('record_memory_use',{memory_id:memoryId,application:'Used it'},{...context,executionId:'foreign-episode'})).success).toBe(false);
  });
  it('validates receipt arguments and never silently creates a missing memory',async()=>{
    for(const args of [{memory_id:'missing',application:'used'},{memory_id:memoryId,application:''},{memory_id:memoryId,application:'a'.repeat(1001)},{memory_id:memoryId,application:'used',evidence_tool_call_ids:'bad'}]) expect((await invoke('record_memory_use',args)).success).toBe(false);
  });
});
