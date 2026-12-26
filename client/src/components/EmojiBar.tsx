import type { CSSProperties } from 'react';
import { DEFAULT_EMOJIS, type FloatingEmoji } from '../types';

interface EmojiBarProps {
  onSend: (emoji: string) => void;
  disabled?: boolean;
}

export function EmojiBar({ onSend, disabled }: EmojiBarProps) {
  return (
    <div className="emoji-bar" role="group" aria-label="Send reaction emoji">
      {DEFAULT_EMOJIS.map((emoji, index) => (
        <button
          key={emoji}
          type="button"
          className="emoji-btn"
          onClick={() => onSend(emoji)}
          disabled={disabled}
          title={index < 9 ? `Send ${emoji} (key ${index + 1})` : `Send ${emoji}`}
          aria-label={`Send ${emoji}`}
        >
          <span>{emoji}</span>
        </button>
      ))}
    </div>
  );
}

interface FloatingEmojiLayerProps {
  items: FloatingEmoji[];
}

export function FloatingEmojiLayer({ items }: FloatingEmojiLayerProps) {
  if (items.length === 0) return null;
  return (
    <div className="floating-emoji-layer" aria-hidden="true">
      {items.map((item) => {
        const style: CSSProperties & Record<string, string> = {
          left: `${item.xPercent}%`,
          '--drift-x': `${item.driftX}px`,
          '--rot': `${item.rotateDeg}deg`,
          '--scale': `${item.scale}`,
        };
        return (
          <div key={item.key} className="floating-emoji" style={style}>
            <span className="floating-emoji-glyph">{item.emoji}</span>
            <span className="floating-emoji-name">{item.senderName}</span>
          </div>
        );
      })}
    </div>
  );
}
