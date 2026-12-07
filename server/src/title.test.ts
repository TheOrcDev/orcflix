import { describe, expect, it } from 'bun:test';
import { cleanTitle } from './media/title.js';

const cases: Array<[string, string, number?]> = [
  ['Grumble Brrip 2024', 'Grumble', 2024],
  ['The.Goblin.Code.1999.1080p.BluRay.x264-GROUP', 'The Goblin Code', 1999],
  ['Starfarer (2014) [2160p] [4K] [BluRay] [5.1] [GROUP]', 'Starfarer', 2014],
  ['pirate_cove_1953_dvdrip_xvid', 'Pirate Cove', 1953],
  ['Orc.Legion.Finale.2019.WEB-DL.H264.AAC-GROUP', 'Orc Legion Finale', 2019],
  ['1905.2019.720p.HDRip', '1905', 2019],
  ['1999 (2009) BRRip', '1999', 2009],
  ['Sky Hunter 2049 (2017) HEVC 10bit', 'Sky Hunter 2049', 2017],
  ['Lark and the Toad [1955] Srpski sinhronizovano', 'Lark and the Toad', 1955],
  ['Tin Parade 3 2010 HDTV', 'Tin Parade 3', 2010],
  ['The.Goblin.Code.1999.1080p.BluRay.x264-GROUP.mkv', 'The Goblin Code', 1999],
  [
    'Dust.Rider.Fury.Lane.2015.2160p.UHD.BluRay.H.265.10bit.HDR.DDP5.1-GROUP.mkv',
    'Dust Rider Fury Lane',
    2015,
  ],
  ['Go.2009.Extended.720p.WEBRip.mp4', 'Go', 2009],
  ['moon.saga.episode.iv.1977.720p', 'Moon Saga Episode IV', 1977],
  ['ORC.LIFE.S01E01.720p.HDTV', 'Orc Life S01E01'],
  [
    'Frog-Man.Into.the.Frog-Pond.2018.1080p.WEB-DL.DD5.1.H264-GROUP',
    'Frog-Man Into the Frog-Pond',
    2018,
  ],
  ['[GROUP] Pip (2017) [1080p]', 'Pip', 2017],
  ['Snowbound 2013 ENG SUBS', 'Snowbound', 2013],
  ['Burrowville MULTi 1080p', 'Burrowville'],
  ['Grumpkin HC HDRip', 'Grumpkin'],
  ['2003 A Moon Voyage 1968 BluRay', '2003 A Moon Voyage', 1968],
  ['THE BADGER KING 1994', 'The Badger King', 1994],
  ['brick ii 1979 dvdrip', 'Brick II', 1979],
  ['Grandma’s Garden 2006 DVDRip', 'Grandma’s Garden', 2006],
  ['Movie (Director’s Cut) 2010 720p', 'Movie (Director’s Cut)', 2010],
  // no junk: unchanged
  ['1999', '1999'],
  ['1905', '1905'],
  ['Sky Hunter 2049', 'Sky Hunter 2049'],
  ['Ogre’s Eleven', 'Ogre’s Eleven'],
  ['Brick II', 'Brick II'],
  ['Tin Parade 3', 'Tin Parade 3'],
  ['Pirate Cove', 'Pirate Cove'],
  ['ROB·O', 'ROB·O'],
  ['The iPhone Movie', 'The iPhone Movie'],
  ['Golem 2.0', 'Golem 2.0'],
  ['Mr. Bog’s Holiday', 'Mr. Bog’s Holiday'],
  // nothing left: the name with dots/underscores as spaces
  ['1080p.BluRay.x264', '1080p BluRay x264'],
];

describe('cleanTitle', () => {
  for (const [name, title, year] of cases) {
    it(`${name} -> ${title}${year ? `, ${year}` : ''}`, () => {
      expect(cleanTitle(name)).toEqual(year === undefined ? { title } : { title, year });
    });
  }
});
