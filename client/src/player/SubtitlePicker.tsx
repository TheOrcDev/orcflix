import { useEffect, useState } from 'react';
import {
  createListboxController,
  Listbox,
  ListboxItem,
  ListboxItemIndicator,
} from '@ui-sdk/react/listbox';
import { OFF, type SubtitleTrack } from './subtitles';

interface SubtitlePickerProps {
  tracks: SubtitleTrack[];
  selected: string;
  onChoose: (id: string) => void;
  // Enter or a press on any option, the selected one included.
  onDone: () => void;
}

// Up/Down through Off and each track, Enter picks; Back is handled by the player.
export function SubtitlePicker({ tracks, selected, onChoose, onDone }: SubtitlePickerProps) {
  const [controller] = useState(() => createListboxController<string>());

  useEffect(() => {
    controller.focus();
  }, [controller]);

  return (
    <div
      className="player-picker"
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onDone();
        }
      }}
      onClick={(event) => {
        if ((event.target as Element).closest('[role="option"]')) onDone();
      }}
    >
      <h2 id="player-picker-title" className="player-picker-title">
        Subtitles
      </h2>
      <Listbox
        className="player-picker-list"
        aria-labelledby="player-picker-title"
        activation="manual"
        controller={controller}
        value={selected}
        onValueChange={(value) => onChoose(value ?? OFF)}
      >
        <ListboxItem className="player-picker-option" value={OFF}>
          Off
          <ListboxItemIndicator className="player-picker-check">✓</ListboxItemIndicator>
        </ListboxItem>
        {tracks.map((track) => (
          <ListboxItem key={track.id} className="player-picker-option" value={track.id}>
            {track.label}
            <ListboxItemIndicator className="player-picker-check">✓</ListboxItemIndicator>
          </ListboxItem>
        ))}
      </Listbox>
    </div>
  );
}
