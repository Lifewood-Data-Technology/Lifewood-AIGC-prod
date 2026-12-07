import {withHubSpotHarness,webhookChecks,ownedArguments,reportFailure} from './isolated/hubspot-harness.mjs';
import {browserLifecycle,optionalLiveReadonly} from './isolated/hubspot-browser.mjs';
ownedArguments();
// 6 webhook checks + 5 Chrome lifecycle checks; any missing or skipped check fails the run.
await withHubSpotHarness(async h=>{
 h.report.liveReadonly=await optionalLiveReadonly(process.argv.includes('--live-readonly'));
 await webhookChecks(h);
 h.step('worker app start');
 await h.start();
 await browserLifecycle(h);
},{expectedChecks:11}).catch(error=>reportFailure('HubSpot Chrome UAT',error));
