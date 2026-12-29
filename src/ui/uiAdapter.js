import chalk from 'chalk';
import { input, password } from '@inquirer/prompts';
import { navInput, navSelect, isEscapeBack, ESCAPE_BACK } from './navPrompt.js';
import { promptReviewWorkflow, openInEditor } from './reviewPrompt.js';
import { createSpinner, printMarkdown, createReadableStreamPrinter } from './renderer.js';
import { ensureStdinRaw } from './ttyManager.js';

export { ESCAPE_BACK, isEscapeBack };

/**
 * Resolves a workflow UI adapter, defaulting to the interactive CLI terminal adapter.
 */
export function resolveUiAdapter(ui = null) {
  if (ui && typeof ui === 'object') {
    return ui;
  }
  return createCliUiAdapter();
}

/**
 * Creates a CLI UI adapter backed by @inquirer/prompts, ora spinners, chalk, and stdout.
 * Preserves exact existing terminal behavior and test stdin keypress compatibility.
 */
export function createCliUiAdapter() {
  return {
    isCli: true,
    get isInteractive() {
      return Boolean(process.stdin?.isTTY);
    },

    async promptText({
      message,
      defaultValue = '',
      prefill = 'tab',
      mask = false,
      allowBack = true
    }) {
      if (!process.stdin?.isTTY) {
        return defaultValue || '';
      }
      ensureStdinRaw();
      if (mask) {
        return password({ message, mask: '*' });
      }
      return navInput({
        message,
        default: defaultValue,
        prefill,
        showBackHint: allowBack
      });
    },

    async select({ message, choices = [], defaultValue, showBackHint = true }) {
      if (!process.stdin?.isTTY) {
        if (defaultValue !== undefined) return defaultValue;
        const first = choices.find((c) => !c.disabled);
        return first ? first.value : undefined;
      }
      ensureStdinRaw();
      return navSelect({
        message,
        choices,
        ...(defaultValue !== undefined ? { default: defaultValue } : {}),
        showBackHint
      });
    },

    async reviewDraft({
      draftContent = '',
      itemLabel = 'draft',
      allowPause = true,
      allowCreativityChange = false,
      preferredEditor = '',
      criticIssues = [],
      cooldownSeconds = undefined,
      isPaid = false,
      quotaManager = null,
      config = null,
      model = '',
      allowStopRemaining = false,
      patchHunks = null
    }) {
      if (allowStopRemaining && process.stdin?.isTTY) {
        const res = await promptReviewWorkflow({
          draftContent,
          itemLabel,
          allowPause,
          allowCreativityChange,
          preferredEditor,
          criticIssues,
          cooldownSeconds,
          isPaid,
          quotaManager,
          config,
          model
        });
        if (res.action === 'pause') return { ...res, action: 'stop' };
        return {
          ...res,
          selectedPatchIds: Array.isArray(patchHunks) ? patchHunks.map((p) => p.id) : undefined
        };
      }
      const res = await promptReviewWorkflow({
        draftContent,
        itemLabel,
        allowPause,
        allowCreativityChange,
        preferredEditor,
        criticIssues,
        cooldownSeconds,
        isPaid,
        quotaManager,
        config,
        model
      });
      return {
        ...res,
        selectedPatchIds: Array.isArray(patchHunks) ? patchHunks.map((p) => p.id) : undefined
      };
    },

    async editDocument({ content = '', preferredEditor = '' }) {
      const edited = await openInEditor(content, preferredEditor);
      const changed = Boolean(edited && edited.trim() && edited.trim() !== content.trim());
      return { submitted: changed, content: edited };
    },

    async promptClarificationStep({
      index = 0,
      total = 1,
      beatNum = 1,
      beatTitle = '',
      qLabel = 'Q1',
      question = '',
      scope = 'beat',
      badgeLabel = '',
      options = []
    }) {
      if (!process.stdin?.isTTY) {
        return { answer: '', skip: true, skipAll: false, openInEditor: false };
      }
      const heading = badgeLabel
        ? badgeLabel
        : scope === 'init'
          ? (beatTitle || 'Story Question')
          : `Beat ${beatNum}${beatTitle ? `: ${beatTitle}` : ''}`;
      console.log(chalk.cyan(`\n  [Clarification ${index + 1}/${total}] ${heading} — ${qLabel}`));
      console.log(chalk.white(`  ${question}`));

      const normalizedOptions = Array.isArray(options)
        ? options
          .map((opt) => (typeof opt === 'string'
            ? { label: opt.trim(), recommended: false }
            : { label: String(opt?.label || '').trim(), recommended: Boolean(opt?.recommended) }))
          .filter((opt) => opt.label.length > 0)
        : [];

      if (normalizedOptions.length > 0) {
        const choice = await navSelect({
          message: 'Choose an option or write your own answer:',
          choices: [
            ...normalizedOptions.map((opt) => ({
              name: opt.recommended ? `(Recommended) ${opt.label}` : opt.label,
              value: { kind: 'option', label: opt.label }
            })),
            { name: 'Type my own answer…', value: { kind: 'custom' } },
            { name: 'Skip', value: { kind: 'skip' } },
            { name: 'Skip all', value: { kind: 'skipAll' } },
            { name: 'Open all in editor', value: { kind: 'editor' } }
          ],
          showBackHint: false
        });
        if (isEscapeBack(choice)) {
          return { answer: '', skip: false, skipAll: true, openInEditor: false };
        }
        if (choice?.kind === 'option') {
          return { answer: choice.label, skip: false, skipAll: false, openInEditor: false };
        }
        if (choice?.kind === 'skip') {
          return { answer: '', skip: true, skipAll: false, openInEditor: false };
        }
        if (choice?.kind === 'skipAll') {
          return { answer: '', skip: false, skipAll: true, openInEditor: false };
        }
        if (choice?.kind === 'editor') {
          return { answer: '', skip: false, skipAll: false, openInEditor: true };
        }
      }

      const ans = await this.promptText({
        message: 'Answer (or type "skip", "skip all", or "editor" to answer all in editor):',
        defaultValue: '',
        allowBack: false
      });
      if (isEscapeBack(ans)) {
        return { answer: '', skip: false, skipAll: true, openInEditor: false };
      }
      const trimmed = String(ans || '').trim();
      const lower = trimmed.toLowerCase();
      if (!trimmed || lower === 'skip' || lower === 's') {
        return { answer: '', skip: true, skipAll: false, openInEditor: false };
      }
      if (lower === 'skip all' || lower === 'skipall') {
        return { answer: '', skip: false, skipAll: true, openInEditor: false };
      }
      if (lower === 'editor' || lower === 'open editor' || lower === 'edit') {
        return { answer: '', skip: false, skipAll: false, openInEditor: true };
      }
      return { answer: trimmed, skip: false, skipAll: false, openInEditor: false };
    },

    emitAgentPlan(planState = {}) {
      this.emitMeta('agent_plan', planState);
    },

    async confirmPreFlight({
      title = 'Confirm Action',
      summary = '',
      intent = '',
      targetLabel = '',
      contextFiles = []
    }) {
      if (!process.stdin?.isTTY) {
        return { decision: 'proceed' };
      }
      const ctxNote = contextFiles.length > 0 ? ` [context: ${contextFiles.join(', ')}]` : '';
      const choice = await this.select({
        message: `${title}${targetLabel ? ` → ${targetLabel}` : ''}${summary ? `\n  ${summary}` : ''}${ctxNote}`,
        choices: [
          { name: 'Proceed with this action', value: 'proceed' },
          { name: 'Adjust target (chapter / beat / file)', value: 'adjust' },
          { name: 'Just answer as a question instead', value: 'question' },
          { name: 'Cancel', value: 'cancel' }
        ],
        defaultValue: 'proceed'
      });
      if (isEscapeBack(choice) || choice === 'cancel') return { decision: 'cancel' };
      return { decision: choice || 'proceed' };
    },

    printPreview(title, content, { markdown = true } = {}) {
      if (title) {
        console.log('\n' + chalk.bold.magenta(title));
      }
      if (markdown) {
        printMarkdown(content);
      } else {
        console.log(chalk.white(content));
      }
    },

    spinner(text) {
      return createSpinner(text);
    },

    createStreamSink({ mode = 'raw', header = '' } = {}) {
      if (header) {
        process.stdout.write(header);
      }
      if (mode === 'readable') {
        const printer = createReadableStreamPrinter();
        return {
          push: (delta) => printer.push(delta),
          end: () => {
            printer.flush();
            console.log('\n');
          }
        };
      }
      return {
        push: (delta) => process.stdout.write(delta),
        end: () => console.log('\n')
      };
    },

    emitMeta(type, payload = {}) {
      if (type === 'citations' && Array.isArray(payload.sources) && payload.sources.length > 0) {
        const label = payload.scope === 'bible' ? 'Referencing Story Bible files' : 'Referencing sources';
        console.log(chalk.dim(`\n  ${label}: [${payload.sources.join(', ')}]`));
      } else if (type === 'backup' && payload.relativePath) {
        console.log(chalk.dim(`[Safety Backup] Saved backup to ${payload.relativePath}`));
      } else if (type === 'agent_plan' && Array.isArray(payload.steps)) {
        const active = payload.steps.find((s) => s.status === 'in_progress' || s.status === 'waiting_approval');
        if (active) {
          const icon = active.status === 'waiting_approval' ? '⏸' : '▶';
          console.log(chalk.cyan(`\n  ${icon} [Agent] ${active.label}${active.detail ? ` — ${active.detail}` : ''}`));
        }
      }
    },

    notify(level = 'info', message = '') {
      if (!message) return;
      if (level === 'error') {
        console.error(chalk.red(message));
      } else if (level === 'warn') {
        console.log(chalk.yellow(message));
      } else if (level === 'success') {
        console.log(chalk.green(message));
      } else if (level === 'dim') {
        console.log(chalk.dim(message));
      } else if (level === 'cyan') {
        console.log(chalk.cyan(message));
      } else {
        console.log(message);
      }
    },

    async fallbackInput(message, defaultValue = '') {
      ensureStdinRaw();
      return input({ message, default: defaultValue });
    }
  };
}
