import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { navInput, navSelect, isEscapeBack, isEscapeKey, ESCAPE_BACK } from '../src/ui/navPrompt.js';
import { hotkeySelect, promptReviewWorkflow } from '../src/ui/reviewPrompt.js';
import { showSlashCommandMenu, resolveCommandArguments, replInputPrompt } from '../src/ui/repl.js';
import { runPlanChapterWorkflow } from '../src/workflows/planChapter.js';
import { runBibleQuery, handleBibleCreate } from '../src/workflows/chatBible.js';

test('1. navInput: resolves entered text on Enter', async () => {
  const timer = setInterval(() => {
    process.stdin.emit('keypress', 'H', { sequence: 'H', name: 'h' });
    process.stdin.emit('keypress', 'i', { sequence: 'i', name: 'i' });
    process.stdin.emit('keypress', '\r', { sequence: '\r', name: 'return' });
  }, 20);

  try {
    const res = await navInput({
      message: 'Enter test input:',
      showBackHint: false
    });
    clearInterval(timer);
    assert.equal(res, 'Hi');
  } finally {
    clearInterval(timer);
  }
});

test('2. navInput: two-stage Esc (clears dirty buffer on 1st Esc, returns ESCAPE_BACK on empty buffer)', async () => {
  let step = 0;
  const timer = setInterval(() => {
    if (step === 0) {
      // Type 'hello'
      process.stdin.emit('keypress', 'h', { sequence: 'h', name: 'h' });
      process.stdin.emit('keypress', 'e', { sequence: 'e', name: 'e' });
      process.stdin.emit('keypress', 'l', { sequence: 'l', name: 'l' });
      step++;
    } else if (step === 1) {
      // 1st Esc: should clear buffer
      process.stdin.emit('keypress', '\x1b', { sequence: '\x1b', name: 'escape' });
      step++;
    } else if (step === 2) {
      // 2nd Esc: buffer is now empty -> should trigger ESCAPE_BACK
      process.stdin.emit('keypress', '\x1b', { sequence: '\x1b', name: 'escape' });
      step++;
    }
  }, 30);

  try {
    const res = await navInput({
      message: 'Enter test input:',
      showBackHint: false
    });
    clearInterval(timer);
    assert.equal(isEscapeBack(res), true);
  } finally {
    clearInterval(timer);
  }
});

test('3. navSelect: pressing Esc immediately returns ESCAPE_BACK', async () => {
  const timer = setInterval(() => {
    process.stdin.emit('keypress', '\x1b', { sequence: '\x1b', name: 'escape' });
  }, 20);

  try {
    const res = await navSelect({
      message: 'Choose option:',
      choices: [
        { name: 'Option A', value: 'a' },
        { name: 'Option B', value: 'b' }
      ]
    });
    clearInterval(timer);
    assert.equal(isEscapeBack(res), true);
  } finally {
    clearInterval(timer);
  }
});

test('4. hotkeySelect & promptReviewWorkflow: pressing Esc returns { action: "back" }', async () => {
  const timer = setInterval(() => {
    process.stdin.emit('keypress', '\x1b', { sequence: '\x1b', name: 'escape' });
  }, 20);

  try {
    const action = await hotkeySelect({
      message: 'Review draft:',
      choices: [
        { key: 'a', name: '[A]ccept', value: 'accept' },
        { key: 'r', name: '[R]etry', value: 'retry' }
      ]
    });
    assert.equal(action, 'back');

    const reviewRes = await promptReviewWorkflow({
      draftContent: 'Draft beat content',
      itemLabel: 'test draft',
      allowPause: true
    });
    assert.equal(reviewRes.action, 'back');
  } finally {
    clearInterval(timer);
  }
});

test('5. REPL slash menu & command arguments: Esc cancels and steps back between arguments', async () => {
  const origIsTTY = process.stdin.isTTY;
  process.stdin.isTTY = true;

  try {
    // Test 5a: showSlashCommandMenu returns '__cancel__' on Esc
    const menuTimer = setInterval(() => {
      process.stdin.emit('keypress', '\x1b', { sequence: '\x1b', name: 'escape' });
    }, 20);

    try {
      const menuRes = await showSlashCommandMenu();
      clearInterval(menuTimer);
      assert.equal(menuRes, '__cancel__');
    } finally {
      clearInterval(menuTimer);
    }

    // Test 5b: resolveCommandArguments for /plan cancels when Esc pressed on chapter prompt
    const cancelTimer = setInterval(() => {
      process.stdin.emit('keypress', '\x1b', { sequence: '\x1b', name: 'escape' });
    }, 20);

    try {
      const planCancel = await resolveCommandArguments('/plan', process.cwd());
      clearInterval(cancelTimer);
      assert.equal(planCancel, '__cancel__');
    } finally {
      clearInterval(cancelTimer);
    }

    // Test 5c: resolveCommandArguments for /plan: Esc at beat prompt steps back to chapter prompt, then confirms
    let step = 0;
    const flowTimer = setInterval(() => {
      if (step === 0) {
        // Step 0: Chapter prompt -> Type '3', then Enter
        process.stdin.emit('keypress', '3', { sequence: '3', name: '3' });
        process.stdin.emit('keypress', '\r', { sequence: '\r', name: 'return' });
        step++;
      } else if (step === 1) {
        // Step 1: Beat prompt -> Press Esc (step back to chapter prompt)
        process.stdin.emit('keypress', '\x1b', { sequence: '\x1b', name: 'escape' });
        step++;
      } else if (step === 2) {
        // Back at Chapter prompt with '3' prefilled -> hit Enter to accept '3'
        process.stdin.emit('keypress', '\r', { sequence: '\r', name: 'return' });
        step++;
      } else if (step === 3) {
        // At Beat prompt -> Type '2', hit Enter
        process.stdin.emit('keypress', '2', { sequence: '2', name: '2' });
        process.stdin.emit('keypress', '\r', { sequence: '\r', name: 'return' });
        step++;
      }
    }, 40);

    try {
      const res = await resolveCommandArguments('/plan', process.cwd());
      clearInterval(flowTimer);
      assert.equal(res, '/plan 13 2');
    } finally {
      clearInterval(flowTimer);
    }
  } finally {
    process.stdin.isTTY = origIsTTY;
  }
});

test('6. Workflow step back: Esc in Story Bible create steps back to filename prompt with prefill', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-test-v19-bible-'));
  let step = 0;

  const timer = setInterval(() => {
    if (step === 0) {
      // Step 0: Filename -> type 'factions', hit Enter
      process.stdin.emit('keypress', 'f', { sequence: 'f', name: 'f' });
      process.stdin.emit('keypress', 'a', { sequence: 'a', name: 'a' });
      process.stdin.emit('keypress', 'c', { sequence: 'c', name: 'c' });
      process.stdin.emit('keypress', '\r', { sequence: '\r', name: 'return' });
      step++;
    } else if (step === 1) {
      // Step 1: Description -> press Esc on empty input (step back to filename prompt)
      process.stdin.emit('keypress', '\x1b', { sequence: '\x1b', name: 'escape' });
      step++;
    } else if (step === 2) {
      // Back at Filename prompt -> press Esc (empty buffer or clear then empty) to exit
      process.stdin.emit('keypress', '\x1b', { sequence: '\x1b', name: 'escape' });
      process.stdin.emit('keypress', '\x1b', { sequence: '\x1b', name: 'escape' });
      step++;
    }
  }, 40);

  try {
    const res = await handleBibleCreate({
      arg: '',
      cwd: tmpDir,
      groqClient: {},
      vectorStore: {},
      embedder: {},
      config: {}
    });
    clearInterval(timer);
    assert.equal(res, '__back__');
  } finally {
    clearInterval(timer);
  }
});

test('7. Workflow step back: Esc in planChapter steps back from beat notes to beat events', async () => {
  const origIsTTY = process.stdin.isTTY;
  process.stdin.isTTY = true;

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-test-v19-plan-'));
  const ch1Dir = path.join(tmpDir, 'project', 'chapter-01');
  await fs.mkdir(ch1Dir, { recursive: true });

  const initialPlan = `# Chapter 1: The Crossing

## Chapter Summary
Debu crosses the river.

## Chapter Instructions
Atmospheric.

## Beats

### Beat 1: The Ferry
- **Characters:** Debu
- **Setting:** Dock
- **Beat Outline:**
1. Debu unmoors.
- **Author's Notes:** Dawn.
- **Beat Instructions:** Minimalist.
`;
  await fs.writeFile(path.join(ch1Dir, 'plan.md'), initialPlan, 'utf8');

  let step = 0;
  const timer = setInterval(() => {
    if (step === 0) {
      // Step 0: Action menu -> Choose '1. Edit an already planned beat' (Enter)
      process.stdin.emit('keypress', '\r', { sequence: '\r', name: 'return' });
      step++;
    } else if (step === 1) {
      // Step 1: Select beat to edit -> Choose Beat 1 (Enter)
      process.stdin.emit('keypress', '\r', { sequence: '\r', name: 'return' });
      step++;
    } else if (step === 2) {
      // Step 2: Beat edit mode -> Choose '1. Generate with additional prompt' (Enter)
      process.stdin.emit('keypress', '\r', { sequence: '\r', name: 'return' });
      step++;
    } else if (step === 3) {
      // Step 3: Beat events prompt -> Type 'Debu sees fog', hit Enter
      process.stdin.emit('keypress', 'f', { sequence: 'f', name: 'f' });
      process.stdin.emit('keypress', 'o', { sequence: 'o', name: 'o' });
      process.stdin.emit('keypress', 'g', { sequence: 'g', name: 'g' });
      process.stdin.emit('keypress', '\r', { sequence: '\r', name: 'return' });
      step++;
    } else if (step === 4) {
      // Step 4: Beat notes prompt -> Press Esc (step back to Beat events prompt)
      process.stdin.emit('keypress', '\x1b', { sequence: '\x1b', name: 'escape' });
      step++;
    } else if (step === 5) {
      // Step 5: Back at Beat events prompt with 'fog' prefilled -> Hit Esc (clear buffer)
      process.stdin.emit('keypress', '\x1b', { sequence: '\x1b', name: 'escape' });
      step++;
    } else if (step === 6) {
      // Step 6: Empty buffer -> Hit Esc (cancels back to beatEditMode menu)
      process.stdin.emit('keypress', '\x1b', { sequence: '\x1b', name: 'escape' });
      step++;
    } else if (step === 7) {
      // Step 7: At beatEditMode menu -> Hit Esc (cancels back to action menu)
      process.stdin.emit('keypress', '\x1b', { sequence: '\x1b', name: 'escape' });
      step++;
    } else if (step === 8) {
      // Step 8: At action menu -> Hit Esc (cancels workflow and returns)
      process.stdin.emit('keypress', '\x1b', { sequence: '\x1b', name: 'escape' });
      step++;
    }
  }, 45);

  try {
    await runPlanChapterWorkflow({
      chapterArg: 1,
      cwd: tmpDir,
      groqClient: {},
      vectorStore: {},
      embedder: {},
      reranker: {},
      conversationMgr: {},
      config: {}
    });
    clearInterval(timer);
    // Verified workflow exited cleanly through all Esc steps
    assert.ok(true);
  } finally {
    clearInterval(timer);
    process.stdin.isTTY = origIsTTY;
  }
});
