import {onDocumentCreated, onDocumentUpdated} from 'firebase-functions/v2/firestore';

import {Clue, Game, Message} from '../../types';
import {gloatOnGuess, heckleOnClue, maybeRunBot, maybeStartGameForBots, replyInSpymasterChat} from '../../util/bots';
import {anthropicApiKey} from '../../util/llm';

// Bots are ADDED entirely client-side: Firestore rules let any signed-in user
// create a `bot_*` user doc and seat it in a room/game directly, so the bot
// appears instantly with no server round trip. Functions only get involved
// once there are moves to make.

// These triggers run the bot brain in response to the same writes the rest of
// the app already makes. They bind the Anthropic secret because a bot action
// may call the LLM router. maybeRunBot is a no-op unless a bot actually fills
// the seat that needs to act, so these are cheap when no bots are playing.

// Turn changes and post-guess board state land as game updates. The generous
// timeout covers the drain loop in maybeRunBot: the lock-holding invocation
// performs every pending bot action (clue -> guesses -> pass -> ...) itself,
// which in an all-bot game can span several LLM calls.
export const onGameUpdateBot = onDocumentUpdated(
    {document: 'games/{gameId}', secrets: [anthropicApiKey], timeoutSeconds: 300},
    async (event) => {
      // Alongside the bot's own moves, a guesser bot may gloat about the other
      // team's wrong guess. Chatter never throws and takes no lock.
      await Promise.all([
        maybeRunBot(event.params.gameId),
        gloatOnGuess(
            event.params.gameId, event.data?.before.data() as Game | undefined,
            event.data?.after.data() as Game | undefined),
      ]);
    });

// A freshly posted clue is the signal for a bot guesser to start guessing —
// and for a guesser bot on the other team to heckle it.
export const onClueCreateBot = onDocumentCreated(
    {
      document: 'games/{gameId}/clues/{clueId}',
      secrets: [anthropicApiKey],
      timeoutSeconds: 300,
    },
    async (event) => {
      await Promise.all([
        maybeRunBot(event.params.gameId),
        heckleOnClue(
            event.params.gameId, event.params.clueId,
            event.data?.data() as Clue | undefined),
      ]);
    });

// A human spymaster talking in the spymaster chat gets an answer from the bot
// spymaster across the table. Bot and server messages are ignored, so this
// can never feed itself.
export const onSpymasterChatCreateBot = onDocumentCreated(
    {
      document: 'games/{gameId}/spymaster-chat/{messageId}',
      secrets: [anthropicApiKey],
    },
    async (event) => {
      await replyInSpymasterChat(
          event.params.gameId, event.params.messageId,
          event.data?.data() as Message | undefined);
    });

// Start the game server-side when both teams are ready and the red spymaster
// (who normally starts the game client-side) is a bot.
export const onRoomUpdateBot = onDocumentUpdated(
    'rooms/{roomId}', async (event) => {
      await maybeStartGameForBots(event.params.roomId);
    });
