import { describe, expect, it } from 'vitest';
import { formatTime } from '../src/ui/formatTime';

// Local times, so the test reads the same in any time zone.
const at = (day: number, hour: number, minute: number) => new Date(2026, 11, day, hour, minute);

describe('times in words', () => {
  it('says "today at" for a time on the same day', () => {
    expect(formatTime(at(15, 16, 5).toISOString(), at(15, 18, 0), 'en-US')).toMatch(/^today at 4:05\sPM$/);
  });
  it('names the day otherwise', () => {
    expect(formatTime(at(14, 9, 30).toISOString(), at(15, 18, 0), 'en-US')).toMatch(/^Mon, Dec 14 at 9:30\sAM$/);
    expect(formatTime(at(15, 19, 0).toISOString(), at(14, 18, 0), 'en-US')).toMatch(/^Tue, Dec 15 at 7:00\sPM$/);
  });
  it('gives back what it was given when that is not a time', () => {
    expect(formatTime('not a time', at(15, 18, 0), 'en-US')).toBe('not a time');
  });
});
