import {Component, ElementRef, Input, OnChanges, OnDestroy, ViewChild} from '@angular/core';
import {Subscription} from 'rxjs';
import {AuthService} from 'src/app/services/auth.service';
import {BotChatterService} from 'src/app/services/bot-chatter.service';
import {BotService} from 'src/app/services/bot.service';
import {GameService} from 'src/app/services/game.service';
import {RoomPresenceService, RoomWatchers} from 'src/app/services/room-presence.service';
import {UtilService} from 'src/app/services/util.service';

import {BotChatter, Game, Room, RoomStatus} from '../../../../types';
import {RoomService} from '../../services/room.service';

// A bot's thought bubble. Bubbles stack per bot (newest at the bottom, nearest
// the avatar) and each one fades out on its own clock.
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

  // everything the bots have said this game, oldest first: the bubbles fade,
  // this scroll-back log under the teams doesn't
  chatterLog: BotChatter[] = [];
  chatterLogOpen = false;
  @ViewChild('chatterLines') private chatterLines?: ElementRef<HTMLElement>;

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
      const grew = lines.length !== this.chatterLog.length;
      this.chatterLog = lines;
      if (grew) this.scrollChatterLog();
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

  toggleChatterLog() {
    this.chatterLogOpen = !this.chatterLogOpen;
    this.scrollChatterLog();
  }

  /** Keep the newest line in view (after the list has rendered it). */
  private scrollChatterLog() {
    setTimeout(() => {
      const el = this.chatterLines?.nativeElement;
      if (el) el.scrollTop = el.scrollHeight;
    });
  }

  /** Team color of whoever said a line, for the log's avatars. */
  teamColor(userId: string): string {
    if (this.game?.blueTeam.userIds.includes(userId)) return 'blue';
    if (this.game?.redTeam.userIds.includes(userId)) return 'red';
    return '';
  }

  trackLine(_index: number, line: BotChatter): string {
    return line.id;
  }

  private clearBubbles() {
    this.bubbleTimers.forEach(timer => clearTimeout(timer));
    this.bubbleTimers.clear();
    this.seenChatter.clear();
    this.bubbles = {};
    this.chatterLog = [];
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
