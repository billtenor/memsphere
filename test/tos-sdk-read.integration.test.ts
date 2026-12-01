import assert from "node:assert/strict";
import test from "node:test";
import { TosPayloadStore } from "../src/data/extensions/tos-payloadstore/store.js";
import { bindTosClient } from "../src/data/extensions/tos-payloadstore/client.js";
import { encodeHeader } from "../src/data/extensions/tos-payloadstore/header.js";
import { readAll, bytesContent } from "../src/data/extensions/shared/payload.js";
import { TosRequestError } from "../src/data/extensions/tos-payloadstore/response.js";
import { fixture, gate, responseChunk } from "./support/tos-sdk-http.js";

const settings = { timeout: 10_000 };
const config = (mode: "raw" | "revision") => ({ mode, region:"cn-beijing",endpoint:"tos-cn-beijing.volces.com",bucket:"probe-bucket",prefix:"test/",credentials:{source:"settings" as const,id:"fixture"} });
const identity = (mode: "raw" | "revision") => ({etag:'"snapshot"',"content-type":mode === "raw" ? "text/plain" : "application/octet-stream","x-tos-meta-memsphere-storage-version":`${mode}-v1`,"x-tos-meta-memsphere-model":Buffer.from("file.json").toString("base64url"),"x-tos-meta-memsphere-content-type":"text/plain"});
const invoke = (store: TosPayloadStore, operation: "get" | "has" | "delete", context = {}) => store[operation](context,"item");

for (const operation of ["get","has","delete"] as const) for (const failure of ["NoSuchKey","NoSuchBucket","AccessDenied","ServerError","malformed","oversized","head-denied"] as const) {
  test(`SDK raw ${operation}: ${failure} is classified without an unsafe DELETE`,settings,async t => {
    const methods: string[] = [], closed: Promise<void>[] = [];
    const f = await fixture(t,(request,response) => {
      methods.push(request.method!); const done = gate(); closed.push(done.promise);response.once("close",done.resolve);
      if (request.method === "HEAD") {response.writeHead(failure === "head-denied" ? 403 : 404);response.end();return;}
      assert.equal(request.method,"GET");
      const status = failure === "AccessDenied" ? 403 : failure === "ServerError" ? 503 : 404;
      response.writeHead(status,{"content-type":"application/json"});
      response.end(failure === "malformed" ? "not json" : failure === "oversized" ? "x".repeat(65537) : JSON.stringify({Code:failure}));
    });
    const store = new TosPayloadStore("store","file.json",config("raw"),bindTosClient(f.sdk,"probe-bucket"));
    if (failure === "NoSuchKey") assert.equal(await invoke(store,operation),operation === "get" ? undefined : false);
    else await assert.rejects(invoke(store,operation),{code:failure === "malformed" ? "HTTP_404" : failure === "oversized" ? "RESPONSE_TOO_LARGE" : failure === "head-denied" ? "HTTP_403" : failure});
    await Promise.all(closed);
    assert.deepEqual(methods,failure === "head-denied" ? ["HEAD"] : ["HEAD","GET"]);
  });
}

for (const operation of ["get","has","delete"] as const) for (const disappears of [false,true]) {
  test(`SDK raw ${operation}: diagnostic 200 closes before EOF and fresh HEAD ${disappears ? "fails safely" : "authorizes current state"}`,settings,async t => {
    const methods: string[] = [], diagnosticClosed = gate();let heads=0;
    const f=await fixture(t,(request,response)=>{
      methods.push(request.method!);
      if(request.method === "HEAD") { if(++heads===1 || disappears) response.writeHead(404); else response.writeHead(200,{...identity("raw"),"content-length":"7"});response.end();return; }
      if(request.method === "GET") {response.once("close",diagnosticClosed.resolve);response.writeHead(200,{...identity("raw"),"content-length":"1000000"});response.write(Buffer.alloc(1024));return;}
      assert.equal(request.method,"DELETE");response.writeHead(204);response.end();
    });
    const store=new TosPayloadStore("store","file.json",config("raw"),bindTosClient(f.sdk,"probe-bucket"));
    if(disappears) await assert.rejects(invoke(store,operation),{code:"STORE_CHANGED"});else assert.ok(await invoke(store,operation));
    await diagnosticClosed.promise;
    assert.deepEqual(methods,["HEAD","GET","HEAD",...(!disappears && operation === "delete" ? ["DELETE"] : [])]);
  });
}

for (const operation of ["get","has","delete"] as const) for (const cancellation of ["signal","deadline"] as const) {
  test(`SDK raw ${operation}: diagnostic error body ${cancellation} closes without DELETE`,settings,async t=>{
    const first=gate(),closed=gate(),methods:string[]=[],consumed=responseChunk(t,"diagnostic-body");
    const f=await fixture(t,(request,response)=>{
      methods.push(request.method!);
      if(request.method === "HEAD") {response.writeHead(404);response.end();return;}
      response.once("close",closed.resolve);response.writeHead(403,{"content-type":"application/json","x-tos-request-id":"diagnostic-body"});response.write('{"Code":"AccessDenied",');first.resolve();
    });
    const controller=f.controller();
    if(cancellation === "deadline") t.mock.timers.enable({apis:["setTimeout"]});
    try {
      const store=new TosPayloadStore("store","file.json",config("raw"),bindTosClient(f.sdk,"probe-bucket"));
      const rejected=assert.rejects(invoke(store,operation,{signal:controller.signal}),{code:cancellation === "signal" ? "ABORTED" : "TOS_DEADLINE"});
      await Promise.all([first.promise,consumed]);if(cancellation === "signal") controller.abort();else t.mock.timers.tick(120001);
      await rejected;await closed.promise;assert.deepEqual(methods,["HEAD","GET"]);
    } finally {controller.abort();if(cancellation === "deadline") t.mock.timers.reset();}
  });
}

for(const defect of ["ignored-range","bad-range","missing-etag","missing-model","bad-format","bad-mime","short-header","long-header","deleted-payload","payload-status","payload-range","payload-etag","payload-short","payload-long"] as const){
  test(`SDK revision read rejects ${defect} through the production Store and releases responses`,settings,async t=>{
    const methods:string[]=[], closed:Promise<void>[]=[];
    const f=await fixture(t,(request,response)=>{
      methods.push(request.method!);const done=gate();closed.push(done.promise);response.once("close",done.resolve);
      assert.equal(request.method,"GET");
      if(request.headers.range === "bytes=0-13"){
        const headers:Record<string,string>={...identity("revision"),"content-range":"bytes 0-13/18"};
        if(defect === "bad-range") headers["content-range"]="bytes 1-14/18";
        if(defect === "missing-etag") delete headers.etag;
        if(defect === "missing-model") delete headers["x-tos-meta-memsphere-model"];
        if(defect === "bad-format") headers["x-tos-meta-memsphere-storage-version"]="raw-v1";
        if(defect === "bad-mime") headers["x-tos-meta-memsphere-content-type"]="invalid";
        response.writeHead(defect === "ignored-range" ? 200 : 206,headers);
        response.write(defect === "short-header" ? encodeHeader(Buffer.alloc(8, 1),false).slice(0,13) : defect === "long-header" ? Buffer.concat([encodeHeader(Buffer.alloc(8, 1),false),Buffer.of(1)]) : encodeHeader(Buffer.alloc(8, 1),defect === "deleted-payload"));response.end();return;
      }
      assert.equal(request.headers.range,"bytes=14-");assert.equal(request.headers["if-match"],'"snapshot"');
      const headers:Record<string,string>={...identity("revision"),"content-range":defect === "payload-range" ? "bytes 15-18/19" : "bytes 14-17/18"};
      if(defect === "payload-etag") headers.etag='"changed"';
      response.writeHead(defect === "payload-status" ? 200 : 206,headers);
      response.write(defect === "payload-short" ? "abc" : defect === "payload-long" ? "abcde" : "abcd");response.end();
    });
    const store=new TosPayloadStore("store","file.json",config("revision"),bindTosClient(f.sdk,"probe-bucket"));
    await assert.rejects(async()=>{const out=await store.get({},"item");assert.ok(out && !out.deleted);await readAll({},out.payloadRecord.payload.content);});
    await Promise.all(closed);assert.ok(methods.every(method=>method === "GET"));
    assert.equal(methods.length,defect.startsWith("payload-") ? 2 : 1);
  });
}

for (const mode of ["raw","revision"] as const) for (const operation of ["get","has","list",...(mode === "raw" ? ["delete" as const] : [])] as const) for (const status of [403,503]) {
  test(`SDK ${mode} ${operation} preserves contradictory ${status}/NoSuchKey as failure`,settings,async t=>{
    const methods:string[]=[];
    const f=await fixture(t,(request,response)=>{
      methods.push(request.method!);
      if(new URL(request.url!,"http://fixture").searchParams.has("list-type")){response.setHeader("content-type","application/json");response.end(JSON.stringify({Contents:[{Key:"test/item"}],IsTruncated:false}));return;}
      if(request.method === "HEAD"){response.writeHead(404);response.end();return;}
      response.writeHead(status,{"content-type":"application/json","x-tos-request-id":"contradictory"});response.end(JSON.stringify({Code:"NoSuchKey"}));
    });
    const store=new TosPayloadStore("store","file.json",config(mode),bindTosClient(f.sdk,"probe-bucket"));
    await assert.rejects(operation === "list" ? store.list({}) : invoke(store,operation),{code:"NoSuchKey",status,requestId:"contradictory"});
    assert.ok(methods.every(method=>method === "GET" || method === "HEAD"));
  });
}
for(const operation of ["create","update","delete"] as const) for(const status of [403,404,503]){
  test(`SDK ${operation} maps NoSuchKey only for a missing conditional target at HTTP ${status}`,settings,async t=>{
    const methods:string[]=[];
    const f=await fixture(t,(request,response)=>{
      methods.push(request.method!);request.resume();request.once("end",()=>{response.writeHead(status,{"content-type":"application/json","x-tos-request-id":"write-error"});response.end(JSON.stringify({Code:"NoSuchKey"}));});
    });
    const store=new TosPayloadStore("store","file.json",config("revision"),bindTosClient(f.sdk,"probe-bucket"));
    const data={id:"item",model:"file.json",payload:{contentType:"text/plain",content:bytesContent(Buffer.from("body"))}};
    const options={expectedRevision:'"original"'};
    const operationResult=operation === "create" ? store.create({},data) : operation === "update" ? store.update({},data,options) : store.delete({},"item",options);
    if(status === 404 && operation !== "create")await assert.rejects(operationResult,{code:"REVISION_CONFLICT"});
    else await assert.rejects(operationResult,{code:"NoSuchKey",status,requestId:"write-error"});
    assert.deepEqual(methods,["PUT"]);
  });
}

for(const phase of ["raw-payload","revision-snapshot","revision-payload"] as const)for(const cancellation of ["deadline","signal"] as const){
  test(`SDK-to-Store ${phase} retains ${cancellation} after response delivery and isolates its peer`,settings,async t=>{
    const mode=phase === "raw-payload" ? "raw" : "revision";
    const consumed=responseChunk(t,"stalled-success"),closed=gate(),peerStarted=gate();let peerClosed=false;
    const f=await fixture(t,(request,response)=>{
      if(request.url!.includes("peer")){
        response.once("close",()=>{peerClosed=true;});response.writeHead(200,{etag:'"peer"'});response.write("pe");peerStarted.resolve();
        void peerGate.promise.then(()=>response.end("er"));return;
      }
      if(request.method === "HEAD"){response.writeHead(200,{...identity(mode),"content-length":"4"});response.end();return;}
      assert.equal(request.method,"GET");
      if(request.headers.range === "bytes=0-13"){
        const header=encodeHeader(Buffer.alloc(8, 1),false);
        response.writeHead(206,{...identity(mode),"content-range":"bytes 0-13/18","content-length":"14","x-tos-request-id":phase === "revision-snapshot" ? "stalled-success" : "snapshot"});
        if(phase !== "revision-snapshot"){response.end(header);return;}
        request.socket.once("close",closed.resolve);response.write(header.subarray(0,5));return;
      }
      assert.equal(request.headers["if-match"],'"snapshot"');
      if(mode === "revision")assert.equal(request.headers.range,"bytes=14-");
      request.socket.once("close",closed.resolve);
      response.writeHead(mode === "raw" ? 200 : 206,{...identity(mode),"content-length":"4","x-tos-request-id":"stalled-success",...(mode === "revision" ? {"content-range":"bytes 14-17/18"} : {})});response.write("a");
    });
    const peerGate=f.gate(),controller=f.controller();
    if(cancellation === "deadline")t.mock.timers.enable({apis:["setTimeout"]});
    try{
      const store=new TosPayloadStore("store","file.json",config(mode),bindTosClient(f.sdk,"probe-bucket"));
      const operation=(async()=>{const record=await store.get({signal:controller.signal},"item");assert.ok(record&&!record.deleted);return readAll({signal:controller.signal},record.payloadRecord.payload.content);})();
      const rejected=assert.rejects(operation,{code:cancellation === "deadline" ? "TOS_DEADLINE" : "ABORTED"});
      const peer=await f.sdk.operate({},[200],()=>f.sdk.getObjectV2({bucket:"probe-bucket",key:"peer"}),{responseStream:value=>value.data.content as import("node:stream").Readable,timeoutMs:240_000});
      const peerBody=import("../src/data/extensions/tos-payloadstore/response.js").then(({readBounded})=>readBounded(f.track(peer.data.content as import("node:stream").Readable),10));
      await Promise.all([consumed,peerStarted.promise]);
      if(cancellation === "deadline")t.mock.timers.tick(120_000);else controller.abort(new TosRequestError("ABORTED"));
      await rejected;await closed.promise;
      assert.equal(peerClosed,false,"The other in-flight response must remain open");peerGate.resolve();assert.equal((await peerBody).toString(),"peer");
    }finally{controller.abort();if(cancellation === "deadline")t.mock.timers.reset();}
  });
}

for (const failure of ["bad-header", "access-denied"] as const) {
  test(`SDK list ${failure} cancels its stalled sibling and leaves an independent list alive`, settings, async t => {
    const siblingConsumed=responseChunk(t,"list-stalled"), siblingClosed=gate(),badStarted=gate(),peerStarted=gate();
    let peerClosed=false;
    const f=await fixture(t,(request,response)=>{
      const url=new URL(request.url!,"http://fixture"),path=decodeURIComponent(url.pathname);
      if(url.searchParams.has("list-type")){
        const keys=url.searchParams.get("prefix")==="peer/"?["peer/item"]:["test/bad","test/stalled"];
        response.setHeader("content-type","application/json");response.end(JSON.stringify({Contents:keys.map(Key=>({Key})),IsTruncated:false}));return;
      }
      const header=encodeHeader(Buffer.alloc(8, 1),false);
      if(path.endsWith("/test/bad")){
        badStarted.resolve();
        void failGate.promise.then(()=>{
          if(failure==="access-denied"){response.writeHead(403,{"content-type":"application/json"});response.end(JSON.stringify({Code:"AccessDenied"}));}
          else {response.writeHead(206,{...identity("revision"),"content-range":"bytes 0-13/18","content-length":"14"});header[0]=0;response.end(header);}
        });return;
      }
      response.writeHead(206,{...identity("revision"),"content-range":"bytes 0-13/18","content-length":"14","x-tos-request-id":path.endsWith("/test/stalled")?"list-stalled":"list-peer"});
      if(path.endsWith("/test/stalled")){request.socket.once("close",siblingClosed.resolve);response.write(header.subarray(0,5));return;}
      assert.ok(path.endsWith("/peer/item"));
      response.once("close",()=>{peerClosed=true;});response.write(header.subarray(0,5));peerStarted.resolve();
      void peerGate.promise.then(()=>response.end(header.subarray(5)));
    });
    const failGate=f.gate(),peerGate=f.gate(),parent=f.controller(),peerController=f.controller();
    const store=new TosPayloadStore("store","file.json",config("revision"),bindTosClient(f.sdk,"probe-bucket"));
    const other=new TosPayloadStore("peer","file.json",{...config("revision"),prefix:"peer/"},bindTosClient(f.sdk,"probe-bucket"));
    const list=store.list({signal:parent.signal}),rejected=assert.rejects(list,{code:failure==="bad-header"?"STORE_INCOMPATIBLE":"AccessDenied"});
    const peer=other.list({signal:peerController.signal});void peer.catch(()=>undefined);
    try{
      await Promise.all([badStarted.promise,siblingConsumed,peerStarted.promise]);
      failGate.resolve();await rejected;
      let timer:ReturnType<typeof setTimeout>|undefined;
      try {await Promise.race([siblingClosed.promise,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error("Failed list left its sibling connection open")),3000);})]);}
      finally{clearTimeout(timer);}
      assert.equal(parent.signal.aborted,false,"Batch failure must not cancel its caller's controller");
      assert.equal(peerClosed,false,"Independent list must remain in flight until explicitly released");
      peerGate.resolve();assert.deepEqual(await peer,{items:[{id:"item"}]});
    }finally{parent.abort();peerController.abort();failGate.resolve();peerGate.resolve();await Promise.allSettled([list,peer,rejected]);}
  });
}
