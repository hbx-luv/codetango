import {Injectable} from '@angular/core';
import {
  collection,
  collectionData,
  Firestore,
  limitToLast,
  orderBy,
  query,
  where,
} from '@angular/fire/firestore';
import {Observable} from 'rxjs';
import {BotChatter, BotPointer} from 'types';

// Only recent lines matter (bubbles fade within seconds). The window is far
// wider than a bubble's life so a client whose clock runs ahead of the
// server's still receives new lines.
const RECENT_WINDOW_MS = 5 * 60 * 1000;

@Injectable({providedIn: 'root'})
export class BotChatterService {
  constructor(private readonly firestore: Firestore) {}

  /** Live feed of the latest things bots have "thought out loud" in a game. */
  watch(gameId: string): Observable<BotChatter[]> {
    const q = query(
        collection(this.firestore, 'games', gameId, 'bot-chatter'),
        where('timestamp', '>', Date.now() - RECENT_WINDOW_MS),
        orderBy('timestamp', 'asc'),
        limitToLast(20),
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
