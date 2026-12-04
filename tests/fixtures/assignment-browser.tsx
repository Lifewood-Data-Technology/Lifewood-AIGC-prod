import {useState} from "react";
import {createRoot} from "react-dom/client";
import Workspace from "../../app/ProjectManagementWorkspace";
import type {ComponentProps} from "react";
type Platform = ComponentProps<typeof Workspace>["platform"];
const params = new URLSearchParams(location.search);
const scenario = params.get("case");
const base:Platform = {
  account:{email:"pm@example.test",name:"PM",access:"project"},permissions:{"projects.manage":true},
  clients:[],projects:[{id:"p",name:"Campaign",project_owner_email:"pm@example.test",status:"待分配"}],
  videos:[{id:"v",name:"Video",project_id:"p"}],
  languages:[{id:"t",video_id:"v",project_id:"p",project_name:"Campaign",video_name:"Video",language:"English",language_code:"en",status:"待分配",revision:1,reviewer_email:scenario==="mixed"?"old":""}],
  team:[{name:"Eva",email:"e",access_group:"production"},{name:"Hedy",email:"q",access_group:"quality"},{name:"Former",email:"old",access_group:"quality"}],
  checkpoints:[],checkpointFiles:[],assignmentHistory:[],handovers:[],fileRecords:[],fileVersions:[],folders:[],audit:[],workflowStatuses:[]
};
function Example(){
  const [platform,setPlatform]=useState(base);
  return <main className="app-shell" data-theme={params.get("theme")}><Workspace platform={platform} locale={params.get("locale")==="en"?"en":"zh"} selectedProjectId="p"
    onOpen={()=>{}} onBack={()=>{}} toast={()=>{}} renderFile={()=>null}
    refreshPlatform={async()=>{
      const reads=Number(document.body.dataset.reads||0)+1;
      document.body.dataset.reads=String(reads);
      if(scenario==="readFailure"&&reads===1)throw Error("offline");
      const latest={...base,languages:base.languages.map(row=>({...row,revision:2,
        editor_email:["complete","partial"].includes(scenario||"")?"e":scenario==="occupied"?"someone":"",
        reviewer_email:scenario==="complete"?"q":row.reviewer_email,
        status:scenario==="closed"?"已终止":"待分配"})),handovers:scenario==="pending"?[{language_project_id:"t",status:"pending"}]:[]};
      setPlatform(latest);return latest;
    }}
    mutate={async(_action,payload)=>{
      const writes=Number(document.body.dataset.writes||0)+1;
      document.body.dataset.writes=String(writes);document.body.dataset.payload=JSON.stringify(payload);
      if(scenario!=="mixed"&&writes===1)throw Object.assign(Error("changed"),{code:"ASSIGNMENT_TASK_CHANGED"});
      return {ok:true};
    }}/>
  </main>;
}
createRoot(document.getElementById("root")!).render(<Example/>);
