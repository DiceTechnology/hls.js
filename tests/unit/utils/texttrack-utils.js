import { expect } from 'chai';
import {
  hasCueOverlapping,
  removeCuesInRange,
} from '../../../src/utils/texttrack-utils';

describe('text track utils', function () {
  const cues = [
    {
      begin: 0,
      end: 5,
      text: 'First 5',
    },
    {
      begin: 5,
      end: 10,
      text: 'Last 5',
    },
  ];

  let track;
  let video;

  beforeEach(function () {
    video = document.createElement('video');
    track = video.addTextTrack('subtitles', 'test');
    cues.forEach((cue) => {
      track.addCue(new VTTCue(cue.begin, cue.end, cue.text));
    });
  });

  describe('clear current cues', function () {
    it('should not fail with empty cue list', function () {
      const emptyTrack = video.addTextTrack('subtitles', 'empty');
      expect(removeCuesInRange(emptyTrack, 0, 10)).to.not.throw;
    });

    it('should clear the cues from track', function () {
      removeCuesInRange(track, 0, 10);
      expect(track.cues.length).to.equal(0);
    });
  });

  describe('hasCueOverlapping', function () {
    it('is true when a cue covers more than the ratio of the range', function () {
      expect(hasCueOverlapping(track, 0.05, 5.05, 0.5)).to.be.true;
      expect(hasCueOverlapping(track, 5.05, 10.05, 0.5)).to.be.true;
    });

    it('is false when no cue covers more than the ratio of the range', function () {
      expect(hasCueOverlapping(track, 3, 7, 0.5)).to.be.false;
      expect(hasCueOverlapping(track, 10, 12, 0.5)).to.be.false;
    });

    it('is false for an empty range', function () {
      expect(hasCueOverlapping(track, 2, 2, 0.5)).to.be.false;
    });

    it('reads the cues of a disabled track and keeps it disabled', function () {
      track.mode = 'disabled';
      expect(hasCueOverlapping(track, 0, 5, 0.5)).to.be.true;
      expect(track.mode).to.equal('disabled');
    });
  });
});
