// Thin public re-export facade preserving all existing imports & tests.
// Implementation lives under ./write/{context,critic,steps,workflow}.js.
export {
  padChapter,
  stripCreativityComments,
  parseChapterPlanHeader,
  parseBeatsFromPlan,
  parseBeatClarifications,
  parseChapterBeats,
  serializeChapterBeats,
  getLastNWords,
  getFirstNWords,
  getCompletedBeatsInChapter,
  getBeatProseFromChapter,
  getProseBeforeBeat,
  commitBeatToChapter,
  runContinuityCritic,
  auditChapterBeatOnDemand,
  runWriteChapterWorkflow,
  generateChapterSummary,
  runFullChapterEditWorkflow
} from './write/workflow.js';
