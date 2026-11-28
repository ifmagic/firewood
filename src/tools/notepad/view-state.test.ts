import { beforeEach, describe, expect, it } from 'vitest';
import {
  VIEW_STATE_KEY_PREFIX,
  clearSavedViewState,
  flushViewStates,
  getSavedViewState,
  saveViewState,
} from './viewState';

describe('notepad view state store', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('persists the latest state to localStorage through the debounce flush', () => {
    saveViewState('persist', { anchor: 120, head: 130, scrollTop: 480 });
    flushViewStates();

    expect(JSON.parse(localStorage.getItem(`${VIEW_STATE_KEY_PREFIX}persist`)!)).toEqual({
      anchor: 120,
      head: 130,
      scrollTop: 480,
    });
  });

  it('reads a state written by a previous session', () => {
    localStorage.setItem(`${VIEW_STATE_KEY_PREFIX}previous`, JSON.stringify({ anchor: 12, head: 12, scrollTop: 240 }));

    expect(getSavedViewState('previous')).toEqual({ anchor: 12, head: 12, scrollTop: 240 });
  });

  it('ignores malformed stored states', () => {
    localStorage.setItem(`${VIEW_STATE_KEY_PREFIX}broken`, '{"anchor":"nope"}');
    localStorage.setItem(`${VIEW_STATE_KEY_PREFIX}garbage`, 'not json');

    expect(getSavedViewState('broken')).toBeNull();
    expect(getSavedViewState('garbage')).toBeNull();
  });

  it('clears both the cache and the stored state', () => {
    saveViewState('gone', { anchor: 1, head: 1, scrollTop: 10 });
    flushViewStates();

    clearSavedViewState('gone');

    expect(localStorage.getItem(`${VIEW_STATE_KEY_PREFIX}gone`)).toBeNull();
    expect(getSavedViewState('gone')).toBeNull();
  });
});
