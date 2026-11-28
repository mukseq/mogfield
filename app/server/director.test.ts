import assert from "node:assert/strict";
import test from "node:test";
import {directorChat, isDirectorChoice} from "./director.js";

test("Director accepts installed model IDs and excludes cloud tags from Local",()=>{
  assert.equal(isDirectorChoice({provider:"local",model:"granite4:3b"}),true);
  assert.equal(isDirectorChoice({provider:"local",model:"kimi-k2:1t-cloud"}),false);
  assert.equal(isDirectorChoice({provider:"custom",model:"gpt-5-mini"}),false);
});

for (const provider of ["openai","grok"] as const) {
  test(`${provider} sends story text to its direct endpoint with structured output`,async(t)=>{
    const key = provider === "openai" ? "OPENAI_API_KEY" : "XAI_API_KEY";
    const before=process.env[key];
    process.env[key]="mock-key-for-test";
    t.after(()=>{if(before===undefined) delete process.env[key]; else process.env[key]=before;});
    t.mock.method(globalThis,"fetch",async(url:string,init:RequestInit)=>{
      assert.equal(new URL(url).host,provider==="openai"?"api.openai.com":"api.x.ai");
      assert.equal(new Headers(init.headers).get("authorization"),"Bearer mock-key-for-test");
      const body=JSON.parse(String(init.body));
      assert.equal(body.response_format.type,"json_schema");
      assert.equal(body.messages[1].content,"A clock on a table");
      return Response.json({choices:[{message:{content:'{"reply":"A close-up."}'},finish_reason:"stop"}]});
    });
    assert.match(await directorChat({provider,model:"test-model"},"Return a plan",[{role:"user",content:"A clock on a table"}],{type:"object"}),/close-up/);
  });
}

test("project workflow export preserves FL2VA endpoint assets and independent Ref2VA inputs", async () => {
  const { projectGraph } = await import("./agent.js");
  const board = {
    title: "Kettle", logline: "", style: "", aspect: "1:1", model: "native-h3", quality: "360p", audio: false,
    characters: [], shots: [] };
  const common = {title:"Kettle",size:"CU",angle:"level",movement:"static",lens:"40mm",lighting:"day",seconds:1, action:"",sound:"",framePrompt:"",videoPrompt:"A kettle",cast:[]};
  const project = {id:"project",title:"Film",messages:[],stage:"board",castIds:[],createdAt:0,updatedAt:0,
    board:{...board,shots:[{...common,id:"a",frameAssetId:"start",endAssetId:"end"},{...common,id:"b",videoMode:"ref2va",referenceIds:["cast","prop"],refClipId:"clip"}]}} as import("./shared.js").AgentProject;
  const graph = projectGraph(project, id=>({path:`/tmp/${id}.png`,url:"",prompt:""}), id=>({path:`/tmp/${id}.mp4`}));
  assert.ok(graph);
  const images=Object.values(graph).filter(n=>n.class_type==="LoadImage").map(n=>n.inputs.image);
  assert.deepEqual(images.sort(),["cast.png","end.png","prop.png","start.png"]);
  const stage = Object.values(graph).find(n=>n.class_type==="MiniMaxH3ImageToVideo")!;
  const input = (field:string) => graph[(stage.inputs[field] as [string,number])[0]].inputs.image;
  assert.equal(input("first_frame"),"start.png");
  assert.equal(input("last_frame"),"end.png");
  assert.ok(Object.values(graph).some(n=>n.class_type==="LoadVideo" && n.inputs.file === "clip.mp4"));
  assert.throws(()=>projectGraph(project),/no longer available/);
});

test("Director revisions keep manual inputs and invalidate frames or takes affected by changed settings", async () => {
  const { cleanBoard, defaultSettings } = await import("./agent.js");
  const settings = defaultSettings();
  const shot = {title: "Kettle", framePrompt: "Green kettle under a window", videoPrompt: "The kettle turns", size: "CU", angle: "eye level", seconds: 2};
  const raw = { style: "daylight", shots: [shot] };
  const board = cleanBoard(raw, [], undefined, settings)!;
  const previous = board.shots[0];
  previous.frame = {status: "succeeded", url: "/old-frame.png"};
  previous.takeId = "old-take";
  assert.equal(cleanBoard(raw, [], board, settings)!.shots[0].takeId, "old-take");

  const newAngle = { ...raw, shots: [{...shot, angle: "overhead"}] };
  const drawn = cleanBoard(newAngle, [], board, settings)!.shots[0];
  assert.equal(drawn.frame, undefined);
  assert.equal(drawn.takeId, undefined);
  previous.frameAssetId = "uploaded-kettle";
  const manual = cleanBoard({...raw, audio: !board.audio}, [], board, settings)!.shots[0];
  assert.equal(manual.frameAssetId, "uploaded-kettle");
  assert.deepEqual(manual.frame, previous.frame);
  assert.equal(manual.takeId, undefined);
});
