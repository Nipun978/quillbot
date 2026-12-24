// Thin public re-export facade preserving all existing imports & tests.
// Implementation lives under ./plan/{context,critic,workflow}.js.
export {
  padChapter,
  stripCreativityComments,
  parseChapterPlanHeader,
  parseBeatsFromPlan,
  updateBeatInPlan,
  upsertChapterOriginalNotes,
  upsertBeatOriginalNotes,
  upsertChapterCreativityComment,
  upsertBeatCreativityComment,
  parseCreativityFlagFromArg,
  loadPastChapterSummaries,
  validatePlanFormat,
  upsertBeatClarificationsInPlan,
  runSingleBeatClarificationsStep,
  runEditSingleBeatPlanWorkflow,
  runClarificationsStep,
  runPlanChapterWorkflow,
  runPlanCritic
} from './plan/workflow.js';
