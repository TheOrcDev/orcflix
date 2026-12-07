// The start screen's optional intro sound. None ships with OrcFlix: put your own short clip at
// client/src/assets/local/intro.m4a (or .mp3/.ogg/.wav; the folder is gitignored) and rebuild.
// Without one, the intro is silent. Vite resolves the glob at build time.
const sounds = import.meta.glob<string>('../assets/local/intro.{m4a,mp3,ogg,wav}', {
  eager: true,
  query: '?url',
  import: 'default',
});

/** The intro sound's URL, or undefined (no local file: no sound). */
export const INTRO_SOUND: string | undefined = Object.values(sounds)[0];
