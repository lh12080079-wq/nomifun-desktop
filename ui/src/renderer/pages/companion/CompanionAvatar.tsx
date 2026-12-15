/**
 * @license
 * Copyright 2025-2026 NomiFun (nomifun.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { getBaseUrl } from '@/common/adapter/httpBridge';
import CustomFigure from './characters/CustomFigure';
import { CUSTOM_CHARACTER_ID, getCharacter } from './characters';
import { customFigureUrlOf } from './characters/customMeta';
import type { CustomFigureMeta, CompanionActivity, CompanionMood } from './characters';
import type { CompanionId } from '@/common/types/ids';

interface CompanionAvatarProps {
  /** Character id from companion config; unavailable IDs use the default. */
  character?: string | null;
  mood: CompanionMood;
  activity: CompanionActivity;
  size?: number;
  displayMode?: 'auto' | 'full';
  /** Required for character==='custom': which companion's figure to load. */
  companionId?: CompanionId;
  /** Required for character==='custom': figure metadata from the companion profile. */
  customFigure?: CustomFigureMeta | null;
  /** 自定义立绘的命中元素（index.tsx 的 data-companion-hit wrapper），用于挂 alpha 掩码。 */
  figureHitRef?: React.RefObject<HTMLElement | null>;
  /** Optional circular clip (desktop figure shape setting). */
  circular?: boolean;
}

/** Renders the configured companion character. The single entry point every page uses. */
const CompanionAvatar: React.FC<CompanionAvatarProps> = ({ character, mood, activity, size, displayMode, companionId, customFigure, figureHitRef, circular = false }) => {
  const avatar = character === CUSTOM_CHARACTER_ID && companionId && customFigure
    ? (
      <CustomFigure
        key={customFigureUrlOf(getBaseUrl(), companionId, customFigure)}
        src={customFigureUrlOf(getBaseUrl(), companionId, customFigure)}
        aspect={customFigure.aspect}
        headBox={customFigure.headBox}
        mood={mood}
        activity={activity}
        size={size}
        displayMode={displayMode}
        hitRef={figureHitRef}
        circular={circular}
      />
    )
    : (() => {
      const { Component } = getCharacter(character);
      return <Component mood={mood} activity={activity} size={size} />;
    })();
  if (!circular) return avatar;
  const box = size ?? 150;
  return (
    <div
      className='nomi-companion-circular'
      style={{ width: box, height: box, borderRadius: '50%', overflow: 'hidden', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: 'none', lineHeight: 0 }}
    >
      {avatar}
    </div>
  );
};

export default CompanionAvatar;
