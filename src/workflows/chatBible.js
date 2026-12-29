// Thin public re-export facade preserving all existing imports & tests.
// Implementation lives under ./bible/{context,workflow}.js.
export {
  isAllowedMentionedFilePath,
  filterMentionedChapterOrPlanFiles,
  buildMentionedFilesContextXml,
  isTrivialGreeting,
  stripMarkdownForStorage,
  runGeneralQuery,
  runBibleQuery,
  mergeBibleEntryIntoFile,
  handleBibleCreate,
  handleBibleEdit,
  handleBibleDelete,
  handleBibleList,
  handleBibleSave
} from './bible/workflow.js';
