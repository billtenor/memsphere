import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDataService } from "../../../src/project/data-service.js";
import type { DataStore } from "../../../src/data/api/data-store.js";
import { createPlainRuntime } from "../../../src/data/extensions/shared/reflection.js";
import { bytesContent } from "../../../src/data/extensions/shared/payload.js";

// Publication links the staged file to the destination without replacing it; a
// target created by another writer after staging must win on every platform.
test("native streaming export publication-race preserves targets and reclaims only its owned staging file",{timeout:30000},async t=>{
  const directory=await fs.mkdtemp(join(tmpdir(),"memsphere-stream-export-")),destination=join(directory,"result.bin");
  const bytes=Buffer.alloc(128*1024,7),outside=Buffer.from("independent target");
  const controller=new AbortController();
  const relay=()=>controller.abort(t.signal.reason);t.signal.addEventListener("abort",relay,{once:true});
  let reads=0;
  const unexpected=async():Promise<never>=>{throw Error("Export must only read its source Store");};
  const store:DataStore={
    kind:"DataStore",id:"assets",model:"file.json",
    async get(_context,id){
      reads++;assert.equal(id,"item");
      return {data:{id,model:"file.json",payload:{contentType:"application/octet-stream",content:bytesContent(bytes)}}};
    },
    has:unexpected,create:unexpected,update:unexpected,delete:unexpected,list:unexpected
  };
  let publications=0;
  const runtime=createPlainRuntime({id:"file.json",root:{kind:"scalar",scalar:"bytes"}});
  const service=createDataService({async openStore(){return {store,runtime,stamp:"fixed",binding:{kind:"data",factory:"test/stream-source",model:"file.json",config:{}}};},async assertStamp(){
    publications++;
    const staging=(await fs.readdir(directory)).filter(name=>name.startsWith(".memsphere-export-"));assert.equal(staging.length,1);
    assert.deepEqual(await fs.readFile(join(directory,staging[0])),bytes);
    await fs.writeFile(destination,outside,{flag:"wx"});
  }});
  const observed=service.exportData({signal:controller.signal},"project","assets","item","payload",destination).catch(error=>error);
  try{
    const error=await observed;assert.equal(error.code,"EEXIST");
    assert.deepEqual(await fs.readFile(destination),outside);
    assert.equal(publications,1);
    assert.deepEqual((await fs.readdir(directory)).filter(name=>name.startsWith(".memsphere-export-")),[]);
    assert.equal(reads,1);
  }finally{
    controller.abort();await observed;
    t.signal.removeEventListener("abort",relay);await fs.rm(directory,{recursive:true,force:true});
  }
});
