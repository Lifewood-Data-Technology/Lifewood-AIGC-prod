import {createRoot} from "react-dom/client";
import TaskReviewPanel from "../../app/TaskReviewPanel";
import ShareClient from "../../app/share/[token]/ShareClient";
import {BusinessTextProvider} from "../../app/BusinessText";

const query=new URLSearchParams(location.search);
const role=query.get("role")==="pm"?"pm":query.get("role")==="sales"?"sales":"customer";
const locale=query.get("locale")==="en"?"en":"zh";
const width=query.get("embed");
createRoot(document.querySelector("#root")!).render(role==="customer"?
  <ShareClient token={query.get("link")||"preview"}/>:
  <BusinessTextProvider locale={locale} source={{}}><main data-theme={query.get("theme")||"light"} style={{maxWidth:width?Number(width):1200,margin:"auto"}}>
    <TaskReviewPanel taskId="fixture-task" reviewRole={role} locale={locale}/>
  </main></BusinessTextProvider>);
