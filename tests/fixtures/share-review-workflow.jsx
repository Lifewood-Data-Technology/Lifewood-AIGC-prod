import { SharesPage, DeliveriesPage } from "../../app/WorkbenchClient";
import { BusinessTextProvider } from "../../app/BusinessText";
import { customerDetailsFixture } from "../customer-details-fixture.mjs";

// The browser harness exposes these existing workbench pages through a test-only Vite transform.
export default function ShareReviewWorkflow({ locale, theme, delivery = false }) {
  const platform = customerDetailsFixture();
  const account = { email: "producer@example.test", access: "project", name: "Alex Wong", initials: "AW" };
  const project = {
    id: "spring", name: "Spring collection", client_name: "North Studio", client_id: "fixture-customer",
    project_owner_email: account.email, sales_email: "sales@example.test", status: "Active",
  };
  const versions = [["fixture-task", "English", "en"], ["cantonese-task", "粤语", "yue"]];
  platform.account = account;
  platform.permissions = { canDeliver: true, canManageProjects: true, "delivery.manage": true, "projects.manage": true };
  platform.projects = [project];
  platform.videos = [{ id: "launch-film", project_id: project.id, name: "Spring film" }];
  platform.languages = versions.map(([id, language, language_code]) => ({
    id, language, language_code, project_id: project.id, video_id: "launch-film", project_name: project.name,
    client_name: project.client_name, video_name: "Spring film", status: delivery ? "待交付" : "待客户预览", revision: 3,
  }));
  platform.files = versions.map(([id, , code]) => ({
    id: id + "-final", project_id: project.id, language_project_id: id, mime_type: "video/mp4", version: 3,
    status: delivery ? "final" : "qc_approved", original_name: "Spring collection · " + code.toUpperCase() + ".mp4", size_bytes: 22_830_419,
  }));
  platform.shares = versions.map(([languageId], index) => ({
    id: "link-" + index, language_project_id: languageId, project_id: project.id, project_name: project.name,
    file_id: platform.files[index].id, client_name: project.client_name, original_name: platform.files[index].original_name,
    kind: delivery ? "delivery" : "preview", scope_type: index ? "file" : "language_task",
    enabled: 1, token: "spring-film-" + index, has_password: index ? 0 : 1, access_count: 2,
    expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
  }));
  const unexpected = () => { throw Error("Unexpected write or navigation in review browser fixture"); };
  const Page = delivery ? DeliveriesPage : SharesPage;
  return <BusinessTextProvider locale={locale} source={platform}>
    <div className="app-shell" data-theme={theme} data-access="project" data-locale={locale}>
      <main className="main-content">
        <Page platform={platform} locale={locale} act={unexpected} refresh={() => {}} toast={() => {}}
          openFiles={unexpected} uploadFile={unexpected} />
      </main>
    </div>
  </BusinessTextProvider>;
}
