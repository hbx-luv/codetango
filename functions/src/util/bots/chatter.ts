import * as admin from 'firebase-admin';

import {BotChatter, Clue, Game, Team, TeamType, TileRole, User} from '../../types';
import {complete} from '../llm';

import {currentTeam, guesserView, teamObj} from './board';

try {
  admin.initializeApp();
} catch (_e) {
  // do nothing, this is fine
}
const db = admin.firestore();

// Bot guessers "think out loud": short lines the client shows as thought
// bubbles off the bot's avatar in the team list. They live in their own
// subcollection so writing one never re-fires the game triggers.
//
// Every line is built from the GUESSER view of the board (words + already
// public reveals), never from tile roles, so a bubble can't leak the key —
// and a bot's "helpful" advice to the other team is a bluff, not a tell.
const CHATTER_COLLECTION = 'bot-chatter';
const MAX_SAY_LENGTH = 140;

// Banter is throwaway flavor: use the cheap model (no `effort`; Haiku rejects
// it) and only Anthropic, since a failed line is simply skipped.
const BANTER_MODEL = 'claude-haiku-4-5';

/** Voice rules shared by every prompt that produces a bubble line. */
export const SAY_STYLE = `
- At most 90 characters. One line, no line breaks.
- Sound like a quick-witted friend at game night: casual, punchy, funny.
- Cheeky and playful, never genuinely mean. No slurs, nothing sexual, nothing
  about anyone's real-world traits.
- Write board words in CAPS. No hashtags, no surrounding quotes, at most one
  emoji, and don't start with your own name.`;

function isBotId(id: string|undefined): boolean {
  return !!id && id.startsWith('bot_');
}

function guesserBots(team: Team|undefined): string[] {
  return (team?.userIds || [])
      .filter(uid => uid !== team?.spymaster && isBotId(uid));
}

function pickOne<T>(items: T[]): T|undefined {
  return items[Math.floor(Math.random() * items.length)];
}

function otherTeam(team: TeamType): TeamType {
  return team === TeamType.RED ? TeamType.BLUE : TeamType.RED;
}

// Bot names never change, so remember them for the life of the instance.
const nameCache = new Map<string, string>();

/** The bot's display name, for a little persona in the prompts. */
export async function botName(botId: string): Promise<string> {
  const cached = nameCache.get(botId);
  if (cached) return cached;
  let name = 'the bot';
  try {
    const snap = await db.collection('users').doc(botId).get();
    name = (snap.data() as User | undefined)?.name?.replace(/^🤖\s*/, '') ||
        name;
    nameCache.set(botId, name);
  } catch (_e) {
    // a missing name only costs flavor
  }
  return name;
}

function cleanSay(text: unknown): string {
  if (typeof text !== 'string') return '';
  let say = text.replace(/\s+/g, ' ').trim();
  // models love wrapping the line in quotes
  say = say.replace(/^["'“”]+|["'“”]+$/g, '').trim();
  if (say.length > MAX_SAY_LENGTH) {
    say = say.slice(0, MAX_SAY_LENGTH - 1).trimEnd() + '…';
  }
  return say;
}

/**
 * Post a bubble line for a bot. Never throws: chatter is decoration and must
 * not be able to stall a bot's actual move. Pass a `docId` for lines triggered
 * by an event, so an at-least-once trigger redelivery can't post twice.
 * Returns true if a line was written.
 */
export async function postChatter(
    gameId: string, botId: string, text: unknown,
    docId?: string): Promise<boolean> {
  try {
    const say = cleanSay(text);
    if (!say) return false;
    const chatter: BotChatter = {userId: botId, text: say, timestamp: Date.now()};
    const col =
        db.collection('games').doc(gameId).collection(CHATTER_COLLECTION);
    if (docId) {
      await col.doc(docId).create(chatter);
    } else {
      await col.add(chatter);
    }
    return true;
  } catch (e) {
    console.warn('bot chatter not posted', e instanceof Error ? e.message : e);
    return false;
  }
}

interface SayResponse {
  say: string;
}

const SAY_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['say'],
  properties: {say: {type: 'string'}},
};

function isSayResponse(v: unknown): v is SayResponse {
  return typeof v === 'object' && v !== null &&
      typeof (v as Record<string, unknown>).say === 'string';
}

/** Generate one banter line and post it under a deterministic doc id. */
async function banter(
    gameId: string, botId: string, docId: string,
    prompt: string): Promise<void> {
  const ref = db.collection('games').doc(gameId).collection(CHATTER_COLLECTION)
                  .doc(docId);
  if ((await ref.get()).exists) return;  // redelivered trigger
  const {say} = await complete(
      {prompt, schema: SAY_SCHEMA, model: BANTER_MODEL}, isSayResponse,
      ['anthropic']);
  await postChatter(gameId, botId, say, docId);
}

function banterIntro(name: string, team: TeamType): string {
  return `You are "${name}", a bot operative (guesser) on the ${
      team} team in a friendly game of Codenames. Like any operative, you see
only the words on the board - you do NOT know which tiles belong to which team.`;
}

/**
 * The other team just got a clue: a guesser bot on the opposing side chimes
 * in, either roasting the clue or "helpfully" steering them wrong.
 */
export async function heckleOnClue(
    gameId: string, clueId: string, clue: Clue|undefined): Promise<void> {
  try {
    if (!clue?.word) return;
    const snap = await db.collection('games').doc(gameId).get();
    const game = snap.data() as Game | undefined;
    if (!game || game.completedAt) return;
    const clueTeam = clue.team;
    if (clueTeam !== TeamType.RED && clueTeam !== TeamType.BLUE) return;
    const myTeam = otherTeam(clueTeam);
    const botId = pickOne(guesserBots(teamObj(game, myTeam)));
    if (!botId) return;

    const {unrevealed} = guesserView(game);
    const words = unrevealed.filter(Boolean);
    if (!words.length) return;  // picture / emoji boards have no words to riff on

    const prompt = `
${banterIntro(await botName(botId), myTeam)}

It's the ${clueTeam} team's turn. Their spymaster just gave them the clue
"${clue.word}" ${clue.guessCount}.

Unrevealed words on the board: ${words.join(', ')}

Write ONE short line that pops up as a thought bubble next to your avatar for
everyone in the game to see. Pick whichever is funnier right now:
- Trash talk: playfully roast the clue or the ${clueTeam} team's chances.
- Astroturf: play oh-so-helpful and confidently nudge the ${clueTeam} team
  toward a board word you think is a BAD fit for their clue. Keep it
  tongue-in-cheek - the kind of shameless misdirection friends try across the
  table.

Style:${SAY_STYLE}

Respond with only a JSON object with exactly one key, "say" (string).
`;
    await banter(gameId, botId, `heckle_${clueId}`, prompt);
  } catch (e) {
    console.warn('bot heckle skipped', e instanceof Error ? e.message : e);
  }
}

/**
 * The guessing team just revealed a tile that wasn't theirs: a guesser bot on
 * the other team gloats about it.
 */
export async function gloatOnGuess(
    gameId: string, before: Game|undefined,
    after: Game|undefined): Promise<void> {
  try {
    if (!before?.tiles || !after?.tiles) return;
    const guessingTeam = currentTeam(before.status);
    if (!guessingTeam) return;
    const idx = after.tiles.findIndex(
        (tile, i) => tile.selected && !before.tiles![i]?.selected);
    if (idx < 0) return;
    const tile = after.tiles[idx];
    if (!tile.word || (tile.role as unknown) === guessingTeam) return;

    const myTeam = otherTeam(guessingTeam);
    const botId = pickOne(guesserBots(teamObj(after, myTeam)));
    if (!botId) return;

    const outcome = tile.role === TileRole.ASSASSIN ?
        `the ASSASSIN - the ${guessingTeam} team just lost the game on the spot` :
        tile.role === TileRole.CIVILIAN ?
        `an innocent bystander - their turn is over with nothing to show for it` :
        `one of YOUR team's agents - a free point for you, and their turn is over`;

    const prompt = `
${banterIntro(await botName(botId), myTeam)}

The ${guessingTeam} team just guessed "${tile.word}" and it turned out to be
${outcome}.

Write ONE short line of gloating trash talk that pops up as a thought bubble
next to your avatar for everyone in the game to see.

Style:${SAY_STYLE}

Respond with only a JSON object with exactly one key, "say" (string).
`;
    await banter(gameId, botId, `gloat_${idx}`, prompt);
  } catch (e) {
    console.warn('bot gloat skipped', e instanceof Error ? e.message : e);
  }
}
