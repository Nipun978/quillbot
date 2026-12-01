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
      model = ''
    }) {
      return promptReviewWorkflow({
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
    },

    async editDocument({ content = '', preferredEditor = '' }) {
      const edited = await openInEditor(content, preferredEditor);
      const changed = Boolean(edited && edited.trim() && edited.trim() !== content.trim());
      return { submitted: changed, content: edited };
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
