import {Component, HostListener, Input, OnChanges, OnDestroy} from '@angular/core';
import {Subscription} from 'rxjs';
import {AuthService} from 'src/app/services/auth.service';
import {BotChatterService} from 'src/app/services/bot-chatter.service';
import {BotService} from 'src/app/services/bot.service';
import {GameService} from 'src/app/services/game.service';
import {RoomPresenceService, RoomWatchers} from 'src/app/services/room-presence.service';
import {UtilService} from 'src/app/services/util.service';

import {BotChatter, Game, Room, RoomStatus} from '../../../../types';
import {RoomService} from '../../services/room.service';

// A bot's thought bubble. Bubbles stack below the bot's chip, newest at the
// bottom, and each one fades and collapses on its own clock.
interface BotBubble {
  id: string;
  text: string;
  leaving: boolean;
}

// Most bubbles one bot can have up at once; a newer thought pushes the oldest
// out early.
const MAX_BUBBLES_PER_BOT = 3;
// Only lines this fresh are shown when the page first loads mid-game.
const FRESH_ON_LOAD_MS = 8_000;
// How many of a bot's past thoughts a click on its ghost brings back.
const RECALL_COUNT = 4;
const RECALL_TIMER = 'recall';
// Must match the .leaving transition in the stylesheet.
const BUBBLE_FADE_MS = 600;

@Component({
  standalone: false,
  selector: 'app-team-lists',
  templateUrl: './team-lists.component.html',
  styleUrls: ['./team-lists.component.scss'],
})
export class TeamListsComponent implements OnChanges, OnDestroy {
  @Input() room: Room;
  @Input() game: Game;
  @Input() setSpymaster: boolean;
  @Input() showScore = false;

  // signed-in viewers of the page who aren't on either team
  spectatorIds: string[] = [];
  // signed-out viewers of the page (aggregate count)
  anonymousWatchers = 0;
  // latest presence snapshot, kept so the spectator list can be refiltered
  // the instant team membership changes rather than on the next presence tick
  private watchers: RoomWatchers = {userIds: [], anonymous: 0};
  private watchersRoomId = '';
  private watchersSub?: Subscription;

  // Everything the bots have said this game, oldest first. A bubble fades
  // after a few seconds, but each bot's latest thought lingers as a small
  // ghost under its name; clicking the ghost brings its recent thoughts back.
  private chatterLog: BotChatter[] = [];
  lastThought: {[userId: string]: string} = {};
  // the bot whose thoughts have been clicked back into view, and its bubbles
  recalled = '';
  recalledBubbles: BotBubble[] = [];

  // thought bubbles currently showing, by bot user id
  bubbles: {[userId: string]: BotBubble[]} = {};
  private chatterGameId = '';
  private chatterSub?: Subscription;
  private seenChatter = new Set<string>();
  private bubbleTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
      private readonly authService: AuthService,
      private readonly botChatter: BotChatterService,
      private readonly botService: BotService,
      private readonly gameService: GameService,
      private readonly roomService: RoomService,
      private readonly utilService: UtilService,
      private readonly roomPresence: RoomPresenceService,
  ) {}

  ngOnChanges() {
    if (this.room?.id && this.room.id !== this.watchersRoomId) {
      this.watchersRoomId = this.room.id;
      this.watchersSub?.unsubscribe();
      this.watchersSub = this.roomPresence.watchers(this.room.id)
                             .subscribe(watchers => {
                               this.watchers = watchers;
                               this.updateSpectators();
                             });
    }

    if ((this.game?.id ?? '') !== this.chatterGameId) {
      this.watchChatter(this.game?.id ?? '');
    }

    // team changes (a spectator joins / a player is removed) must refilter
    // the spectator list immediately, not wait for the next presence emission
    this.updateSpectators();
  }

  /** Spectators are anyone with the page open who isn't on a team. */
  private updateSpectators() {
    this.spectatorIds =
        this.watchers.userIds.filter(id => !this.isOnATeam(id));
    this.anonymousWatchers = this.watchers.anonymous;
  }

  /** Whether the "Add bot" button should show for a team. */
  get canAddBot(): boolean {
    return this.game && !this.game.completedAt &&
        this.room?.status === RoomStatus.ASSIGNING_ROLES &&
        this.loggedInAndInRoom;
  }

  /** Seat a bot on the team immediately (direct client-side write). */
  addBot(team: 'redTeam'|'blueTeam') {
    this.botService.addBotToTeam(this.game, team);
  }

  /** Whether a user occupies a seat on either team */
  private isOnATeam(userId: string): boolean {
    return !!this.game &&
        (this.game.blueTeam.userIds.includes(userId) ||
         this.game.redTeam.userIds.includes(userId));
  }

  /** Follow the bots' chatter for a game, dropping any bubbles still up. */
  private watchChatter(gameId: string) {
    this.chatterGameId = gameId;
    this.chatterSub?.unsubscribe();
    this.clearBubbles();
    if (!gameId) return;

    let firstBatch = true;
    this.chatterSub = this.botChatter.watch(gameId).subscribe(lines => {
      this.chatterLog = lines;
      const lastThought: {[userId: string]: string} = {};
      for (const line of lines) lastThought[line.userId] = line.text;
      this.lastThought = lastThought;
      for (const line of lines) {
        if (this.seenChatter.has(line.id)) continue;
        this.seenChatter.add(line.id);
        // history from before the page opened stays quiet, unless it's so
        // recent that the bot is effectively still saying it
        if (firstBatch && Date.now() - line.timestamp > FRESH_ON_LOAD_MS) {
          continue;
        }
        this.showBubble(line);
      }
      firstBatch = false;
    });
  }

  private showBubble(line: BotChatter) {
    // a fresh thought replaces the ones being looked back at
    if (this.recalled === line.userId) this.clearRecall();
    const stack = [...(this.bubbles[line.userId] ?? [])];
    stack.push({id: line.id, text: line.text, leaving: false});
    this.bubbles = {...this.bubbles, [line.userId]: stack};

    // too chatty: usher the oldest thoughts out to make room
    const staying = stack.filter(bubble => !bubble.leaving);
    staying.slice(0, Math.max(0, staying.length - MAX_BUBBLES_PER_BOT))
        .forEach(bubble => this.dismissBubble(line.userId, bubble.id));

    // long enough to read, longer for longer thoughts
    const holdMs = Math.min(13_000, Math.max(7_000, 5_000 + line.text.length * 60));
    this.setBubbleTimer(
        line.id, holdMs, () => this.dismissBubble(line.userId, line.id));
  }

  /** Fade a bubble out, then remove it once the fade has finished. */
  private dismissBubble(userId: string, bubbleId: string) {
    const bubble = this.bubbles[userId]?.find(b => b.id === bubbleId);
    if (!bubble || bubble.leaving) return;
    bubble.leaving = true;
    this.setBubbleTimer(bubbleId, BUBBLE_FADE_MS, () => {
      this.bubbleTimers.delete(bubbleId);
      this.bubbles = {
        ...this.bubbles,
        [userId]: (this.bubbles[userId] ?? []).filter(b => b.id !== bubbleId),
      };
    });
  }

  private setBubbleTimer(bubbleId: string, ms: number, fn: () => void) {
    clearTimeout(this.bubbleTimers.get(bubbleId));
    this.bubbleTimers.set(bubbleId, setTimeout(fn, ms));
  }

  /** The bubbles to draw for a bot: recalled ones if open, else live ones. */
  bubblesFor(userId: string): BotBubble[] {
    return this.recalled === userId ? this.recalledBubbles :
                                      (this.bubbles[userId] ?? []);
  }

  /** True while every bubble a bot has up is fading out. */
  allLeaving(userId: string): boolean {
    return this.bubblesFor(userId).every(bubble => bubble.leaving);
  }

  /** Whether the bot's faded "ghost" thought should show under its name. */
  showGhost(userId: string): boolean {
    // it reappears as the last live bubble starts folding back into it
    const live = this.bubbles[userId] ?? [];
    return !!this.lastThought[userId] &&
        (this.recalled === userId || live.every(bubble => bubble.leaving));
  }

  /** Click on a ghost: bring that bot's recent thoughts back, or put them away. */
  toggleRecall(userId: string, event: Event) {
    event.stopPropagation();
    if (this.recalled === userId) {
      this.closeRecall();
      return;
    }
    this.clearRecall();
    this.recalled = userId;
    this.recalledBubbles =
        this.chatterLog.filter(line => line.userId === userId)
            .slice(-RECALL_COUNT)
            .map(line => ({id: line.id, text: line.text, leaving: false}));
  }

  /** Fade the recalled thoughts back out. Any click elsewhere does this. */
  @HostListener('document:click')
  closeRecall() {
    if (!this.recalled || this.recalledBubbles.some(b => b.leaving)) return;
    this.recalledBubbles.forEach(bubble => bubble.leaving = true);
    this.setBubbleTimer(RECALL_TIMER, BUBBLE_FADE_MS, () => this.clearRecall());
  }

  private clearRecall() {
    clearTimeout(this.bubbleTimers.get(RECALL_TIMER));
    this.bubbleTimers.delete(RECALL_TIMER);
    this.recalled = '';
    this.recalledBubbles = [];
  }

  private clearBubbles() {
    this.bubbleTimers.forEach(timer => clearTimeout(timer));
    this.bubbleTimers.clear();
    this.seenChatter.clear();
    this.bubbles = {};
    this.chatterLog = [];
    this.lastThought = {};
    this.recalled = '';
    this.recalledBubbles = [];
  }

  trackBubble(_index: number, bubble: BotBubble): string {
    return bubble.id;
  }

  ngOnDestroy() {
    this.watchersSub?.unsubscribe();
    this.chatterSub?.unsubscribe();
    this.clearBubbles();
  }

  get loggedInAndInRoom(): boolean {
    return this.isLoggedIn && this.room && this.isInRoom;
  }

  get isInRoom(): boolean {
    return this.room.userIds.includes(this.authService.currentUserId);
  }

  get isLoggedIn(): boolean {
    return this.authService.authenticated;
  }

  get notOnATeamYet(): boolean {
    return this.game &&
        !this.game.redTeam.userIds.includes(this.authService.currentUserId) &&
        !this.game.blueTeam.userIds.includes(this.authService.currentUserId);
  }

  showJoinButton(team: 'redTeam'|'blueTeam') {
    return this.game && !this.game.completedAt &&
        (this.canSwapTeams(team) || this.notOnATeamYet);
  }

  canSwapTeams(team: 'redTeam'|'blueTeam'): boolean {
    return this.game && this.room.status === RoomStatus.ASSIGNING_ROLES &&
        !this.game[team].userIds.includes(this.authService.currentUserId);
  }

  userClicked(userId: string, team: 'redTeam'|'blueTeam') {
    if (this.setSpymaster) {
      this.assignSpymaster(userId, team);
    }
  }

  async assignSpymaster(userId: string, team: 'redTeam'|'blueTeam') {
    let proceed = true;

    // when not in the set spymaster phase, confirm the change of spymaster
    if (!this.setSpymaster) {
      proceed = await this.utilService.confirm(
          'Change Spymaster?',
          'Are you sure you want to change the spymaster in the middle of a game?',
          'Set Spymaster', 'Nevermind');
    }

    if (proceed) {
      this.gameService.assignSpymaster(this.game.id, userId, team);
    }
  }

  async remove(userId: string, team: 'redTeam'|'blueTeam') {
    let proceed = true;

    // when not in the set spymaster phase, confirm the removal
    if (!this.setSpymaster) {
      proceed = await this.utilService.confirm(
          'Remove Player?',
          'Are you sure you want to remove this player in the middle of a game?',
          'Remove', 'Nevermind');
    }

    // quit early if they choose nevermind
    if (!proceed) return;

    this.gameService.removePlayerFromGame(this.game.id, userId);

    // in the case that the player being removed is the current spymaster,
    // delete the spymaster field
    const thisTeam = this.game[team];
    if (userId === thisTeam.spymaster) {
      thisTeam.spymaster = null;
    }
  }

  async joinTeam(team: 'redTeam'|'blueTeam') {
    if (!this.isLoggedIn) {
      await this.authService.loginWithGoogle();
    }

    if (!this.isInRoom) {
      this.roomService.joinRoom(this.room.id);
    }

    this.gameService.addPlayerToTeam(
        this.game.id,
        this.authService.currentUserId,
        team,
    );
  }
}
