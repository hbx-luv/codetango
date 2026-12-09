import {Injectable} from '@angular/core';
import {
  collection,
  collectionData,
  Firestore,
  limitToLast,
  orderBy,
  query,
} from '@angular/fire/firestore';
import {Observable} from 'rxjs';
import {BotChatter, BotPointer} from 'types';

// Plenty for a whole game; the team list keeps these as a scroll-back log.
const MAX_LINES = 150;

@Injectable({providedIn: 'root'})
export class BotChatterService {
  constructor(private readonly firestore: Firestore) {}

  /** Live feed of everything bots have "thought out loud" in a game. */
  watch(gameId: string): Observable<BotChatter[]> {
    const q = query(
        collection(this.firestore, 'games', gameId, 'bot-chatter'),
        orderBy('timestamp', 'asc'),
        limitToLast(MAX_LINES),
    );
    return collectionData(q, {idField: 'id'}) as Observable<BotChatter[]>;
  }

  /** Where each advising bot is currently pointing on the board. */
  pointers(gameId: string): Observable<BotPointer[]> {
    return collectionData(
               collection(this.firestore, 'games', gameId, 'bot-pointers')) as
        Observable<BotPointer[]>;
  }
}
