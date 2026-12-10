import {
  createPrompt,
  useState,
  useKeypress,
  usePrefix,
  usePagination,
  useRef,
  useMemo,
  useEffect,
  isBackspaceKey,
  isEnterKey,
  isUpKey,
  isDownKey,
  isNumberKey,
  isTabKey,
  Separator,
  ValidationError,
  makeTheme
} from '@inquirer/core';
import { cursorHide } from '@inquirer/ansi';
import colors from 'yoctocolors-cjs';
import figures from '@inquirer/figures';
import { ensureStdinRaw } from './ttyManager.js';

export const ESCAPE_BACK = Symbol.for('quillbot.escape_back');

export function isEscapeBack(val) {
  return val === ESCAPE_BACK || val?.__isEscapeBack === true;
}

export function isEscapeKey(key) {
  if (!key) return false;
  return key.name === 'escape' || key.name === 'esc' || (key.sequence === '\x1b' && !key.name);
}

const inputTheme = {
  validationFailureMode: 'keep'
};

export const navInputPrompt = createPrompt((config, done) => {
  const { prefill = 'tab', showBackHint = true } = config;
  const theme = makeTheme(inputTheme, config.theme);
  const [status, setStatus] = useState('idle');
  const [defaultValue = '', setDefaultValue] = useState(config.default);
  const [errorMsg, setError] = useState();
  const [value, setValue] = useState('');
  const prefix = usePrefix({ status, theme });

  async function validate(val) {
    const { required, pattern, patternError = 'Invalid input' } = config;
    if (required && !val) {
      return 'You must provide a value';
    }
    if (pattern && !pattern.test(val)) {
      return patternError;
    }
    if (typeof config.validate === 'function') {
      return (await config.validate(val)) || 'You must provide a valid value';
    }
    return true;
  }

  useKeypress(async (key, rl) => {
    if (status !== 'idle') {
      return;
    }

    // Esc handling: Two-stage
    if (isEscapeKey(key)) {
      const currentBuf = rl.line !== undefined ? rl.line : value;
      if (currentBuf && currentBuf.length > 0) {
        // Stage 1: Line buffer is dirty -> clear line
        rl.clearLine(0);
        setValue('');
        setDefaultValue(undefined);
        setError(undefined);
        return;
      }
      // Stage 2: Line buffer is empty -> step back
      setValue(ESCAPE_BACK);
      setStatus('done');
      done(ESCAPE_BACK);
      return;
    }

    if (isEnterKey(key)) {
      const answer = value || defaultValue;
      setStatus('loading');
      const isValid = await validate(answer);
      if (isValid === true) {
        setValue(answer);
        setStatus('done');
        done(answer);
      } else {
        if (theme.validationFailureMode === 'clear') {
          setValue('');
        } else {
          rl.write(value);
        }
        setError(isValid);
        setStatus('idle');
      }
    } else if (isBackspaceKey(key) && !value) {
      setDefaultValue(undefined);
    } else if (isTabKey(key) && !value && defaultValue) {
      setDefaultValue(undefined);
      rl.clearLine(0);
      rl.write(defaultValue);
      setValue(defaultValue);
    } else {
      setValue(rl.line !== undefined ? rl.line : (value + (key.sequence || '')));
      setError(undefined);
    }
  });

  useEffect((rl) => {
    if (prefill === 'editable' && defaultValue) {
      rl.write(defaultValue);
      setValue(defaultValue);
    }
  }, []);

  const backHint = showBackHint && status === 'idle' ? colors.dim(' (Esc: back)') : '';
  const message = `${theme.style.message(config.message, status)}${backHint}`;
  let formattedValue = value;
  if (isEscapeBack(value)) {
    formattedValue = colors.dim('← back');
  } else if (typeof config.transformer === 'function') {
    formattedValue = config.transformer(value, { isFinal: status === 'done' });
  } else if (status === 'done') {
    formattedValue = theme.style.answer(value);
  }

  let defaultStr;
  if (defaultValue && status !== 'done' && !value && prefill !== 'editable') {
    defaultStr = theme.style.defaultAnswer(defaultValue);
  }
  let error = '';
  if (errorMsg) {
    error = theme.style.error(errorMsg);
  }

  return [
    [prefix, message, defaultStr, formattedValue]
      .filter((v) => v !== undefined)
      .join(' '),
    error
  ];
});

export async function navInput(config = {}) {
  ensureStdinRaw();
  return navInputPrompt(config);
}

const selectTheme = {
  icon: { cursor: figures.pointer },
  style: {
    disabled: (text) => colors.dim(`- ${text}`),
    description: (text) => colors.cyan(text),
    keysHelpTip: (keys) =>
      keys
        .map(([key, action]) => `${colors.bold(key)} ${colors.dim(action)}`)
        .join(colors.dim(' • '))
  },
  helpMode: 'always',
  indexMode: 'hidden',
  keybindings: []
};

function isSelectable(item) {
  return !Separator.isSeparator(item) && !item.disabled;
}

function normalizeChoices(choices) {
  return choices.map((choice) => {
    if (Separator.isSeparator(choice)) return choice;
    if (typeof choice === 'string') {
      return {
        value: choice,
        name: choice,
        short: choice,
        disabled: false
      };
    }
    const name = choice.name ?? String(choice.value);
    const normalizedChoice = {
      value: choice.value,
      name,
      short: choice.short ?? name,
      disabled: choice.disabled ?? false
    };
    if (choice.description) {
      normalizedChoice.description = choice.description;
    }
    return normalizedChoice;
  });
}

export const navSelectPrompt = createPrompt((config, done) => {
  const { loop = true, pageSize = 7, showBackHint = true } = config;
  const theme = makeTheme(selectTheme, config.theme);
  const { keybindings } = theme;
  const [status, setStatus] = useState('idle');
  const [cancelled, setCancelled] = useState(false);
  const prefix = usePrefix({ status, theme });
  const searchTimeoutRef = useRef();
  const searchEnabled = !keybindings.includes('vim');
  const items = useMemo(() => normalizeChoices(config.choices), [config.choices]);
  const bounds = useMemo(() => {
    const first = items.findIndex(isSelectable);
    const last = items.findLastIndex(isSelectable);
    if (first === -1) {
      throw new ValidationError('[navSelect prompt] No selectable choices. All choices are disabled.');
    }
    return { first, last };
  }, [items]);
  const defaultItemIndex = useMemo(() => {
    if (!('default' in config)) return -1;
    return items.findIndex((item) => isSelectable(item) && item.value === config.default);
  }, [config.default, items]);
  const [active, setActive] = useState(defaultItemIndex === -1 ? bounds.first : defaultItemIndex);
  const selectedChoice = items[active];

  useKeypress((key, rl) => {
    clearTimeout(searchTimeoutRef.current);

    // Esc handling: immediate step back in menus
    if (isEscapeKey(key)) {
      setCancelled(true);
      setStatus('done');
      done(ESCAPE_BACK);
      return;
    }

    if (isEnterKey(key)) {
      setStatus('done');
      done(selectedChoice.value);
    } else if (isUpKey(key, keybindings) || isDownKey(key, keybindings)) {
      rl.clearLine(0);
      if (
        loop ||
        (isUpKey(key, keybindings) && active !== bounds.first) ||
        (isDownKey(key, keybindings) && active !== bounds.last)
      ) {
        const offset = isUpKey(key, keybindings) ? -1 : 1;
        let next = active;
        do {
          next = (next + offset + items.length) % items.length;
        } while (!isSelectable(items[next]));
        setActive(next);
      }
    } else if (isNumberKey(key) && !Number.isNaN(Number(rl.line))) {
      const selectedIndex = Number(rl.line) - 1;
      let selectableIndex = -1;
      const position = items.findIndex((item) => {
        if (Separator.isSeparator(item)) return false;
        selectableIndex++;
        return selectableIndex === selectedIndex;
      });
      const item = items[position];
      if (item != null && isSelectable(item)) {
        setActive(position);
      }
      searchTimeoutRef.current = setTimeout(() => {
        rl.clearLine(0);
      }, 700);
    } else if (isBackspaceKey(key)) {
      rl.clearLine(0);
    } else if (searchEnabled) {
      const searchTerm = (rl.line || '').toLowerCase();
      const matchIndex = items.findIndex((item) => {
        if (Separator.isSeparator(item) || !isSelectable(item)) return false;
        return item.name.toLowerCase().startsWith(searchTerm);
      });
      if (matchIndex !== -1) {
        setActive(matchIndex);
      }
      searchTimeoutRef.current = setTimeout(() => {
        rl.clearLine(0);
      }, 700);
    }
  });

  useEffect(() => () => {
    clearTimeout(searchTimeoutRef.current);
  }, []);

  const message = theme.style.message(config.message, status);
  let helpLine;
  if (theme.helpMode !== 'never') {
    const keys = [
      ['↑↓', 'navigate'],
      ['⏎', 'select']
    ];
    if (showBackHint) {
      keys.push(['Esc', 'back']);
    }
    helpLine = theme.style.keysHelpTip(keys);
  }

  let separatorCount = 0;
  const page = usePagination({
    items,
    active,
    renderItem({ item, isActive, index }) {
      if (Separator.isSeparator(item)) {
        separatorCount++;
        return ` ${item.separator}`;
      }
      const indexLabel = theme.indexMode === 'number' ? `${index + 1 - separatorCount}. ` : '';
      if (item.disabled) {
        const disabledLabel = typeof item.disabled === 'string' ? item.disabled : '(disabled)';
        return theme.style.disabled(`${indexLabel}${item.name} ${disabledLabel}`);
      }
      const color = isActive ? theme.style.highlight : (x) => x;
      const cursor = isActive ? theme.icon.cursor : ` `;
      return color(`${cursor} ${indexLabel}${item.name}`);
    },
    pageSize,
    loop
  });

  if (status === 'done') {
    if (cancelled) {
      return [prefix, message, colors.dim('← back')].filter(Boolean).join(' ');
    }
    return [prefix, message, theme.style.answer(selectedChoice?.short || selectedChoice?.name || '')]
      .filter(Boolean)
      .join(' ');
  }

  const { description } = selectedChoice || {};
  const lines = [
    [prefix, message].filter(Boolean).join(' '),
    page,
    ' ',
    description ? theme.style.description(description) : '',
    helpLine
  ]
    .filter(Boolean)
    .join('\n')
    .trimEnd();

  return `${lines}${cursorHide}`;
});

export async function navSelect(config = {}) {
  ensureStdinRaw();
  return navSelectPrompt(config);
}

export { Separator };
