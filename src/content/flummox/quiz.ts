import type { SemanticBlock, TeletextColor } from '../../types/teletext.ts';
import { compileScreen, imageRenderer, type CompiledScreen, type ScreenHint } from '../compile.ts';
import { SLOT_WIDTHS, parseMarkup } from '../markup.ts';
import { sextant, type RgbaImage } from '../mosaic.ts';
import type { RowSource, TextRowSource } from '../schema.ts';
import { blockBitmap } from '../blockFont.ts';
import { layoutRows, slotsUsed } from '../wrap.ts';
import type { GridRow } from '../../types/teletext.ts';
import type { CompiledQuiz, QuizQuestionSource, QuizSource } from './types.ts';
import { SHARE_NETWORKS, shareMessage } from '../../flummox/share.ts';

/** Exactly this many questions a game (SPEC §5). */
export const QUESTION_COUNT = 12;

/** The longest answer: one portrait line after the margin, the colour block and a space. */
export const MAX_ANSWER_LENGTH = 28;

export const ANSWER_COLORS: readonly TeletextColor[] = ['red', 'green', 'yellow', 'cyan'];

const QUIZ_KEYS = ['edition', 'title', 'greeting', 'checkpoints', 'share', 'verdicts', 'questions'];
const QUESTION_KEYS = ['question', 'answers', 'correct', 'quip'];
const VERDICT_KEYS = ['min', 'text'];

/** Felix's line after a right answer, when the question has no `quip`. */
const STOCK_QUIPS = ['Right! Felix is impressed.', 'Correct! Felix nods slowly.', 'Spot on! Felix makes a note.'];

const FELIX_ALT = 'Felix Flummox, the quizmaster: a grinning yellow-faced cartoon with a green quiff, round glasses, a red bow tie and a blue jacket.';
const FELIX_FLUMMOXED_ALT = 'Felix Flummox, the quizmaster, cross-eyed and open-mouthed, with a bead of sweat.';

/** What Felix wears for a dated special (src/content/specials), added to his description. */
const COSTUME_ALT: Record<string, string> = {
  halloween: "Today his quiff is under a witch's hat, and he's holding up a jack-o'-lantern.",
  christmas: "Today he's wearing a Santa hat and holding up a present.",
};
const COSTUME_FLUMMOXED_ALT: Record<string, string> = {
  halloween: "He's wearing a witch's hat.",
  christmas: "He's wearing a Santa hat.",
};

/**
 * The colours of the game's pages. A costume can bring its own: Halloween's
 * add orange and purple, which real Teletext never had, for that week only.
 */
interface Colours {
  /** The logo's picture: `flummox-logo` in yellow, or a costume's own. */
  logo: string;
  /** The lines between the parts of a page. */
  rule: TeletextColor;
  /** A special's title under the logo, such as HALLOWEEN SPECIAL. */
  title: TeletextColor;
  /** Felix's name, the score and other highlights. */
  accent: TeletextColor;
  /** Felix's words in his speech bubble. */
  speech: TeletextColor;
  /** The bar under a question. Not the "Press red" bars: they match the red key. */
  choiceBar: TeletextColor;
}

const COLOURS: Colours = { logo: 'flummox-logo', rule: 'red', title: 'magenta', accent: 'yellow', speech: 'blue', choiceBar: 'blue' };
const COSTUME_COLOURS: Record<string, Colours> = {
  halloween: { logo: 'flummox-logo-halloween', rule: 'purple', title: 'green', accent: 'orange', speech: 'purple', choiceBar: 'purple' },
  // Christmas keeps to real Teletext's colours: a red logo and speech, green lines and question bar, a white title
  christmas: { logo: 'flummox-logo-christmas', rule: 'green', title: 'white', accent: 'yellow', speech: 'red', choiceBar: 'green' },
};

/** Felix's pictures and their descriptions, in a costume or not, and the colours that go with them. */
interface Look {
  /** Added to the picture's name: `felix-halloween`, `felix-narrow-halloween-flummoxed`. */
  costume?: string;
  alt: string;
  flummoxedAlt: string;
  colours: Colours;
}

const lookFor = (costume?: string): Look =>
  costume
    ? {
        costume,
        alt: `${FELIX_ALT} ${COSTUME_ALT[costume] ?? ''}`.trim(),
        flummoxedAlt: `${FELIX_FLUMMOXED_ALT} ${COSTUME_FLUMMOXED_ALT[costume] ?? ''}`.trim(),
        colours: COSTUME_COLOURS[costume] ?? COLOURS,
      }
    : { alt: FELIX_ALT, flummoxedAlt: FELIX_FLUMMOXED_ALT, colours: COLOURS };

/** The costumes Felix has pictures for (`scripts/art/felix.mjs`). */
export const COSTUMES = Object.keys(COSTUME_ALT);

/** The logo in chunky mosaic letters, as Bamboozle! had: yellow, or a costume's colour. */
const logo = (c: Colours): RowSource => ({ image: c.logo, alt: 'Flummox!', rows: 3, pixelArt: true });

/** A line across the screen (red, or a costume's colour), between the parts of a page. */
const rule = (c: Colours): string => `{${c.rule}}{rule}{/}`;

const NBSP = '\u00a0';

/** The middle third of a cell, as `{rule}` draws. */
const BAR = sextant(0b001100);

interface Width {
  cols: number;
  /** Felix's picture: with his raised hand (16 cells across) where there's room, without it (14) in portrait. */
  felix: 'felix' | 'felix-narrow';
  /** The speech bubble's width beside Felix: the text column less Felix and a margin. */
  bubble: number;
}

const WIDE: Width = { cols: 38, felix: 'felix', bubble: 38 - 16 - 2 };
const NARROW: Width = { cols: 32, felix: 'felix-narrow', bubble: 32 - 14 - 2 };

/** How many cells some markup takes on screen: a slot its width, `{{` one cell, other tags none. */
const cellsOf = (markup: string): number =>
  Array.from(markup.replace(/\{slot:(\w+)\}/g, (_, name: string) => 'x'.repeat(SLOT_WIDTHS[name] ?? 0)).replace(/\{\{/g, '{').replace(/\{[^{}]*\}/g, '')).length;

/** Greedy word wrap of markup into lines of at most `width` cells. */
const wrapWords = (markup: string, width: number): string[] => {
  const lines: string[] = [];
  let line = '';
  for (const word of markup.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (line && cellsOf(next) > width) {
      lines.push(line);
      line = word;
    } else line = next;
  }
  if (line) lines.push(line);
  return lines;
};

/** Plain text from a question's markup, safe to put back into markup. */
const plain = (markup: string): string => parseMarkup(markup).segments.map((seg) => seg.text).join('').replace(/\{/g, '{{');

/**
 * Felix's speech bubble: blue words on a white box `width` cells wide, then
 * a white tail stepping down towards him, as Bamboozle! drew its quizmaster's.
 */
const bubble = (markup: string, width: number, colour: TeletextColor): TextRowSource[] => {
  const inner = width - 2;
  const lines = wrapWords(markup, inner).map((line): TextRowSource => {
    const text = line.replace(/ /g, NBSP);
    return { text: `{bg:white}{${colour}}${NBSP}${text}${NBSP.repeat(inner - cellsOf(line) + 1)}{/}{/}`, screenOnly: true };
  });
  const tail = `${sextant(0b000011).repeat(3)}${sextant(0b001100).repeat(2)}${sextant(0b110000).repeat(2)}`;
  return [...lines, { text: `${' '.repeat(width - 7)}{white}${tail}{/}`, screenOnly: true }];
};

/** Felix's height in rows: 8, as Bamber was. */
const FELIX_ROWS = 8;

/**
 * Felix at the right edge, speaking. The bubble is centred on his face (all
 * but his shoulders' row), so a short line leaves no gap below it.
 */
const felix = (says: string, width: Width, flummoxed = false, look: Look = lookFor()): RowSource => {
  const said = bubble(says, width.bubble, look.colours.speech);
  const above = Math.max(0, Math.floor((FELIX_ROWS - 1 - said.length) / 2));
  const name = look.costume ? `${width.felix}-${look.costume}` : width.felix;
  return {
    image: flummoxed ? `${name}-flummoxed` : name,
    alt: flummoxed ? look.flummoxedAlt : look.alt,
    rows: FELIX_ROWS,
    pixelArt: true,
    align: 'right',
    beside: [...Array.from({ length: above }, (): TextRowSource => ({ text: '', screenOnly: true })), ...said],
  };
};

/** A line centred across the screen (less the margin), double height if `big`. */
const centredText = (markup: string, width: Width): string =>
  `${' '.repeat(Math.max(0, Math.floor((width.cols - 1 - cellsOf(markup)) / 2)))}${markup}`;
const centred = (markup: string, width: Width, big = false): TextRowSource => ({
  text: centredText(markup, width),
  screenOnly: true,
  ...(big ? { doubleHeight: true } : {}),
});

/** A bar of colour across the bottom with the words in white, as Bamboozle! signed off its pages. */
const bar = (markup: string, bg: TeletextColor, width: Width): string => {
  const room = width.cols - 1;
  const before = Math.floor((room - cellsOf(markup)) / 2);
  return `{bg:${bg}}{white}${NBSP.repeat(before)}${markup.replace(/ /g, NBSP)}${NBSP.repeat(room - before - cellsOf(markup))}{/}{/}`;
};

/** The red line with the score set into its right end, like Ceefax's "1/26". */
const scoreRule = (width: Width, c: Colours): string => `{${c.rule}}${BAR.repeat(width.cols - 1 - 11)}{/} {white}SCORE{/} {${c.accent}}{slot:score}{/} {${c.rule}}${BAR}{/}`;

const paragraph = (text: string): SemanticBlock => ({ kind: 'paragraph', content: [{ text }] });
const heading = (text: string): SemanticBlock => ({ kind: 'heading', content: [{ text }] });
const scoreParagraph: SemanticBlock = { kind: 'paragraph', content: [{ text: 'Score: ' }, { text: '', slot: 'score' }] };


const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

const unknownKeys = (value: object, allowed: string[]) => Object.keys(value).filter((k) => !allowed.includes(k));

/** Checks the shape of `quiz.json` (SPEC §7, rules 1, 2, 3, 5 and 6), returning the problems found. */
export const quizErrors = (data: unknown): string[] => {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return ['is not a JSON object'];
  const quiz = data as Record<string, unknown>;
  const errors: string[] = unknownKeys(quiz, QUIZ_KEYS).map((k) => `unknown key "${k}"; the keys are ${QUIZ_KEYS.join(', ')}`);

  if (!isText(quiz.edition)) errors.push('"edition" must name this set of questions');
  if (quiz.title !== undefined && (!isText(quiz.title) || quiz.title.includes('{'))) errors.push('"title" must be plain text, shown under the logo');
  if (quiz.greeting !== undefined && !isText(quiz.greeting)) errors.push('"greeting" must be what Felix says before a first game');
  if (!isText(quiz.share) || !quiz.share.includes('{score}')) errors.push('"share" must be the shared message, with {score} where the score goes');

  const questions = quiz.questions;
  if (!Array.isArray(questions) || questions.length !== QUESTION_COUNT) {
    errors.push(`"questions" must list exactly ${QUESTION_COUNT} questions`);
  }

  const checkpoints = quiz.checkpoints;
  if (
    !Array.isArray(checkpoints) ||
    !checkpoints.every((c, i) => Number.isInteger(c) && c >= 1 && c < QUESTION_COUNT && (i === 0 || c > checkpoints[i - 1]))
  ) {
    errors.push(`"checkpoints" must be question numbers between 1 and ${QUESTION_COUNT - 1}, in order`);
  }

  const verdicts = quiz.verdicts;
  if (!Array.isArray(verdicts) || verdicts.length === 0) {
    errors.push('"verdicts" must list at least one { "min": N, "text": "…" }');
  } else {
    verdicts.forEach((v, i) => {
      const where = `verdict ${i + 1}`;
      if (typeof v !== 'object' || v === null) return errors.push(`${where} must be { "min": N, "text": "…" }`);
      errors.push(...unknownKeys(v, VERDICT_KEYS).map((k) => `${where}: unknown key "${k}"`));
      const { min, text } = v as Record<string, unknown>;
      if (!Number.isInteger(min) || (min as number) < 0 || (min as number) > QUESTION_COUNT) {
        errors.push(`${where}: "min" must be a score from 0 to ${QUESTION_COUNT}`);
      }
      if (!isText(text)) errors.push(`${where}: "text" is required`);
    });
    const mins = verdicts.map((v) => (v as { min?: unknown })?.min);
    if (!mins.includes(0)) errors.push('"verdicts" must have one with "min": 0, so every score gets a verdict');
    if (new Set(mins).size !== mins.length) errors.push('two verdicts have the same "min"');
  }

  (Array.isArray(questions) ? questions : []).forEach((q, i) => {
    const where = `question ${i + 1}`;
    if (typeof q !== 'object' || q === null) return errors.push(`${where} must be an object`);
    errors.push(...unknownKeys(q, QUESTION_KEYS).map((k) => `${where}: unknown key "${k}"; the keys are ${QUESTION_KEYS.join(', ')}`));
    const { question, answers, correct, quip } = q as Record<string, unknown>;
    if (!isText(question)) errors.push(`${where}: "question" is required`);
    else if (parseMarkup(question).links.length) errors.push(`${where}: the question can't link to a page`);
    if (quip !== undefined && !isText(quip)) errors.push(`${where}: "quip" must be some text`);
    if (!Array.isArray(answers) || answers.length !== 4 || !answers.every(isText)) {
      errors.push(`${where}: "answers" must be four answers (red, green, yellow, cyan)`);
    } else {
      answers.forEach((a: string, n) => {
        if (a.includes('{')) errors.push(`${where}: answer ${n + 1} ("${a}") must be plain text`);
        if (Array.from(a).length > MAX_ANSWER_LENGTH) {
          errors.push(`${where}: answer ${n + 1} ("${a}") is ${Array.from(a).length} characters; the limit is ${MAX_ANSWER_LENGTH}`);
        }
      });
      if (new Set(answers.map((a: string) => a.trim().toLowerCase())).size !== 4) errors.push(`${where}: two answers are the same`);
    }
    if (!Number.isInteger(correct) || (correct as number) < 0 || (correct as number) > 3) {
      errors.push(`${where}: "correct" must be 0 (red) to 3 (cyan)`);
    }
  });

  return errors;
};

/**
 * A question's four answers, as Bamboozle! set them: a solid block of the
 * key's colour, then the answer in white, double height, a row between each.
 * Kept out of the mirror, which has buttons. Portrait's block is a cell narrower.
 */
const answerRows = (answers: string[], width: Width): TextRowSource[] =>
  answers.flatMap((answer, i): TextRowSource[] => {
    const block = NBSP.repeat(width === WIDE ? 3 : 2);
    const gap = width === WIDE ? '  ' : ' ';
    const row: TextRowSource = {
      text: `{answer:${i}}{bg:${ANSWER_COLORS[i]}}${block}{/}${gap}{white}${answer.replace(/\{/g, '{{')}{/}{/}`,
      doubleHeight: true,
      screenOnly: true,
    };
    return i < answers.length - 1 ? [row, ''] : [row];
  });

const stageOf = (stages: number[], question: number) => stages.filter((s) => s <= question).at(-1) ?? 0;

interface ScreenSource {
  rows: RowSource[];
  narrowRows: RowSource[];
  hint: ScreenHint;
  semantic: SemanticBlock[];
}

/** The same screen at both widths, which differ only in where the words wrap. */
const both = (rows: (w: Width) => RowSource[], hint: (w: Width) => string, semantic: SemanticBlock[], gap = true): ScreenSource => ({
  rows: rows(WIDE),
  narrowRows: rows(NARROW),
  hint: { wide: hint(WIDE), narrow: hint(NARROW), gap },
  semantic,
});

const ANY_COLOUR = (w: Width) => centredText('{cyan}PRESS ANY COLOUR TO CONTINUE{/}', w);

/** Every screen of the game, in the style of Bamboozle!'s pages (SPEC §4). */
const screens = (quiz: QuizSource, look: Look) => {
  const c = look.colours;
  const LOGO = logo(c);
  const RULE = rule(c);
  const felixSays = (says: string, w: Width, flummoxed = false) => felix(says, w, flummoxed, look);
  const greeting = quiz.greeting ?? "Hello! I'm Felix. Think you can flummox me? Press red to begin.";
  // A special's title, such as HALLOWEEN SPECIAL, sits under the logo on the intro
  const head = (w: Width): RowSource[] => (quiz.title ? [LOGO, centred(`{${c.title}}${quiz.title}{/}`, w), RULE] : [LOGO, RULE]);
  const total = quiz.questions.length;
  const stages = [0, ...quiz.checkpoints];
  const checkpointText = quiz.checkpoints.length > 1 ? `${quiz.checkpoints.slice(0, -1).join(', ')} or ${quiz.checkpoints.at(-1)}` : `${quiz.checkpoints[0]}`;
  const introText = `Our resident quizmaster, {${c.accent}}Felix Flummox{/}, will pose ${total} questions. Press the coloured key for your answer. Get one wrong and it's back to the last checkpoint, after question ${checkpointText}.`;
  const introAsk = `{${c.accent}}Can you get all ${total} first time?{/}`;
  const introSemantic = (says: string): SemanticBlock[] => [
    paragraph(parseMarkup(introText).segments.map((seg) => seg.text).join('')),
    paragraph(`Can you get all ${total} first time?`),
    { kind: 'image', alt: look.alt },
    paragraph(says),
  ];

  return {
    stages,
    intro: both(
      (w) => [...head(w), introText, introAsk, felixSays(greeting, w)],
      (w) => bar('Press red to begin', 'red', w),
      introSemantic(parseMarkup(greeting).segments.map((seg) => seg.text).join('')),
    ),
    introBest: both(
      (w) => [...head(w), introText, introAsk, felixSays(`Welcome back! Your best so far is {slot:best} out of ${total}. Press red to beat it.`, w)],
      (w) => bar('Press red to begin', 'red', w),
      [
        ...introSemantic('').slice(0, -1),
        {
          kind: 'paragraph',
          content: [{ text: 'Welcome back! Your best so far is ' }, { text: '', slot: 'best' }, { text: ` out of ${total}. Press red to beat it.` }],
        },
      ],
    ),
    introResume: both(
      (w) => [...head(w), introText, introAsk, felixSays('Welcome back! You were on question {slot:resume}. Press red to carry on, or green to start again.', w)],
      (w) => bar('Press red to carry on', 'red', w),
      [
        ...introSemantic('Welcome back! You were on question'),
        { kind: 'paragraph', content: [{ text: '', slot: 'resume' }] },
        paragraph('Press red to carry on, or green to start again.'),
      ],
    ),
    question: (q: QuizQuestionSource, i: number): ScreenSource =>
      both(
        (w) => [felixSays(`Question ${i + 1}. ${plain(q.question)}`, w), scoreRule(w, c), ...answerRows(q.answers, w)],
        (w) => bar('Press the colour of your choice', c.choiceBar, w),
        [
          heading(`Question ${i + 1} of ${total}`),
          scoreParagraph,
          { kind: 'image', alt: look.alt },
          paragraph(parseMarkup(q.question).segments.map((seg) => seg.text).join('')),
        ],
        false,
      ),
    correct: (q: QuizQuestionSource, i: number): ScreenSource => {
      const says = plain(q.quip ?? STOCK_QUIPS[i % STOCK_QUIPS.length]);
      return both(
        (w) => [LOGO, RULE, felixSays(`${says} {slot:point}`, w), RULE, centred('{green}CORRECT!{/}', w, true), '', centred(`{${c.accent}}SCORE {slot:score}{/}`, w, true)],
        ANY_COLOUR,
        [
          heading('Correct!'),
          { kind: 'image', alt: look.alt },
          paragraph(says.replace(/\{\{/g, '{')),
          { kind: 'paragraph', content: [{ text: '', slot: 'point' }] },
          scoreParagraph,
        ],
      );
    },
    flummoxed: (stage: number): ScreenSource => {
      const says = `That's not the answer! Back you go to question ${stage + 1}.`;
      return both(
        (w) => [LOGO, RULE, felixSays(says, w, true), RULE, centred('{white}BAD LUCK{/}', w, true), '', centred(`{${c.accent}}YOU'VE BEEN FLUMMOXED!{/}`, w, true)],
        ANY_COLOUR,
        [heading("Bad luck! You've been flummoxed!"), { kind: 'image', alt: look.flummoxedAlt }, paragraph(says), scoreParagraph],
      );
    },
    checkpoint: (stage: number): ScreenSource => {
      const says = `Well done! You're safe now: get one wrong and you only go back to question ${stage + 1}.`;
      return both(
        (w) => [LOGO, RULE, felixSays(says, w), RULE, centred('{green}CHECKPOINT!{/}', w, true), '', centred(`{${c.accent}}SCORE {slot:score}{/}`, w, true)],
        ANY_COLOUR,
        [heading('Checkpoint!'), { kind: 'image', alt: look.alt }, paragraph(says), scoreParagraph],
      );
    },
    share: (score: number): ScreenSource => {
      const message = shareMessage(quiz.share, score);
      return both(
        () => [
          LOGO,
          RULE,
          '{yellow}SHARE YOUR SCORE{/}',
          `{white}${message.replace(/\{/g, '{{')}{/}`,
          '',
          ...SHARE_NETWORKS.map((n, i) => ({ text: `{answer:${i}}{icon:${n.icon}} {white}${n.name}{/}{/}`, screenOnly: true })),
        ],
        () => '{cyan}Pick one, or yellow to copy.{/}',
        [heading('Share your score'), paragraph(message)],
      );
    },
    finished: (verdict: string, min: number): ScreenSource => {
      const says = `Well done! You got {slot:score} of ${total} right first time. ${verdict}`;
      return both(
        (w) => [LOGO, RULE, felixSays(says, w, min >= 9), RULE, centred(`{white}SCORE{/} {${c.accent}}{slot:score}{/} {white}OF ${total}{/}`, w, true), '', centred('{green}{slot:newbest}{/}', w, true)],
        (w) => bar('Press red to play again', 'red', w),
        [
          heading('You beat Felix!'),
          { kind: 'image', alt: min >= 9 ? look.flummoxedAlt : look.alt },
          { kind: 'paragraph', content: [{ text: 'You got ' }, { text: '', slot: 'score' }, { text: ` of ${total} right first time.` }] },
          paragraph(parseMarkup(verdict).segments.map((seg) => seg.text).join('')),
          { kind: 'paragraph', content: [{ text: '', slot: 'newbest' }] },
        ],
      );
    },
  };
};

/** A link-preview card is a widescreen Teletext screen: 56 columns, a header, then 23 rows. */
export const CARD_COLS = 56;
export const CARD_ROWS = 23;

/** The card's content is laid out this wide and centred, so it survives a square crop (WhatsApp). */
const CARD_INNER: Width = { cols: 44, felix: 'felix', bubble: 44 - 16 - 2 };
const CARD_SHIFT = (CARD_COLS - CARD_INNER.cols) / 2;

/** Text in the bold block font at twice its size: four rows of mosaic, centred across the card. */
const bigText = (text: string, color: TeletextColor): GridRow[] => {
  const bitmap = blockBitmap(text, 'bold').map((row) => Array.from(row, (ch) => ch + ch).join(''));
  const tall = bitmap.flatMap((row) => [row, row]);
  const cells = Math.ceil(tall[0].length / 2);
  const before = Math.floor((CARD_COLS - cells) / 2);
  return Array.from({ length: tall.length / 3 }, (_, r) => {
    let line = '';
    for (let c = 0; c < cells; c++) {
      let bits = 0;
      for (let p = 0; p < 6; p++) if (tall[3 * r + Math.floor(p / 2)][2 * c + (p % 2)] === '#') bits |= 1 << p;
      line += sextant(bits);
    }
    return { segments: [{ text: ' '.repeat(before) }, { text: line, color, mosaic: true }] };
  });
};

/** Moves laid-out rows to the middle of the card; a rule still runs edge to edge. */
const centreRows = (rows: GridRow[]): GridRow[] =>
  rows.map((row) => (row.fill !== undefined ? row : { ...row, segments: [{ text: ' '.repeat(CARD_SHIFT) }, ...row.segments] }));

/**
 * The link-preview cards (SPEC §6, Share images): page 152's own, and one per
 * score with Felix saying the verdict, flummoxed himself for 9 and over.
 */
const cards = (quiz: QuizSource, renderImage: ReturnType<typeof imageRenderer>, errors: string[], look: Look): CompiledQuiz['cards'] => {
  const c = look.colours;
  const LOGO = logo(c);
  const RULE = rule(c);
  // A special's title, such as HALLOWEEN SPECIAL, goes under the logo
  const title: RowSource[] = quiz.title ? [centred(`{${c.title}}${quiz.title}{/}`, CARD_INNER)] : [];
  const total = quiz.questions.length;
  const card = (where: string, top: RowSource[], score: GridRow[], bottom: RowSource[]): GridRow[] => {
    const lay = (sources: RowSource[]) => {
      const laid = layoutRows(sources, CARD_INNER.cols, true, renderImage);
      errors.push(...laid.errors.map((e) => `quiz.json card ${where}: ${e}`));
      return centreRows(laid.rows);
    };
    const rows = [...lay(top), ...score, ...lay(bottom)];
    if (slotsUsed(rows) > CARD_ROWS) errors.push(`quiz.json card ${where}: needs ${slotsUsed(rows)} rows; a card has ${CARD_ROWS}`);
    return rows;
  };
  const footer = [RULE, centred('{cyan}Can you flummox Felix?{/} {white}Key{/} {yellow}152{/} {white}on STEEVEFAX{/}', CARD_INNER)];
  const verdicts = [...quiz.verdicts].sort((a, b) => b.min - a.min);
  return {
    intro: card(
      'intro',
      [LOGO, ...title, RULE, ...(title.length ? [''] : ['', '']), felix(`Hello! I'm Felix Flummox, and I have ${total} questions for you on page 152. Get one wrong and you're FLUMMOXED!`, CARD_INNER, false, look), ''],
      [],
      [centred('{yellow}CAN YOU FLUMMOX FELIX?{/}', CARD_INNER, true), '', RULE, centred('{white}Key{/} {yellow}152{/} {white}on STEEVEFAX{/}', CARD_INNER)],
    ),
    scores: Array.from({ length: total + 1 }, (_, score) => {
      const verdict = plain(verdicts.find((v) => score >= v.min)!.text);
      return card(
        `score ${score}`,
        [LOGO, ...title, RULE, centred('{white}I SCORED{/}', CARD_INNER, true)],
        [...bigText(`${score}/${total}`, 'yellow'), { segments: [] }],
        [felix(verdict, CARD_INNER, score >= 9, look), ...footer],
      );
    }),
  };
};

/**
 * Checks `quiz.json` and lays out every screen of the game for both widths
 * (SPEC §7). Any screen that doesn't fit the grid is an error naming it.
 */
export const compileQuiz = (
  data: unknown,
  images: Readonly<Record<string, RgbaImage>>,
  { file = 'quiz.json', costume }: { file?: string; costume?: string } = {},
): { quiz?: CompiledQuiz; errors: string[] } => {
  const shape = quizErrors(data);
  if (shape.length) return { errors: shape.map((e) => `${file}: ${e}`) };
  const source = data as QuizSource;
  const renderImage = imageRenderer(images);
  const errors: string[] = [];
  const build = (where: string, screen: ScreenSource): CompiledScreen => {
    const compiled = compileScreen(screen.rows, `${file} ${where}`, renderImage, screen.hint, screen.narrowRows);
    errors.push(...compiled.errors);
    if (compiled.links.length) errors.push(`${file} ${where}: can't link to pages`);
    return { wide: compiled.wide, narrow: compiled.narrow, semantic: screen.semantic ?? compiled.semantic };
  };

  const s = screens(source, lookFor(costume));
  const quiz: CompiledQuiz = {
    edition: source.edition,
    stages: s.stages,
    message: source.share,
    questions: source.questions.map((q, i) => ({
      question: parseMarkup(q.question).segments.map((seg) => seg.text).join(''),
      answers: q.answers,
      correct: q.correct,
      screen: build(`question ${i + 1}`, s.question(q, i)),
      correctScreen: build(`question ${i + 1} (correct)`, s.correct(q, i)),
    })),
    intro: build('intro', s.intro),
    introBest: build('intro (with a best score)', s.introBest),
    introResume: build('intro (carry on)', s.introResume),
    flummoxed: s.stages.map((stage) => build(`flummoxed (back to ${stage + 1})`, s.flummoxed(stage))),
    checkpoint: s.stages.slice(1).map((stage) => build(`checkpoint (${stage + 1})`, s.checkpoint(stage))),
    finished: [...source.verdicts]
      .sort((a, b) => b.min - a.min)
      .map((v) => ({ min: v.min, text: v.text, screen: build(`finished (${v.min}+)`, s.finished(v.text, v.min)) })),
    share: Array.from({ length: source.questions.length + 1 }, (_, score) => build(`share (${score})`, s.share(score))),
    cards: cards(source, renderImage, errors, lookFor(costume)),
  };
  return errors.length ? { errors } : { quiz, errors };
};

/** The stage (index of its first question) that question `i` belongs to. */
export const stageFor = (stages: number[], i: number): number => stageOf(stages, i);
