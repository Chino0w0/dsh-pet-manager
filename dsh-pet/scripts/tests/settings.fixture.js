import { useState, useEffect, useRef, useCallback } from 'react';
import { createRoot } from 'react-dom/client';
import { jsx } from 'react/jsx-runtime';
import { flattenConfigPets } from '../../src/shared/config.ts';
import { dicts, makePetConfigSection, petBridge } from '../../src/client/settings.ts';

// 容器先提供拍平的初始快照，设置页随后以 GET /config 的成品替换。
petBridge.current = flattenConfigPets(window.initialConfig);
petBridge.template = petBridge.current[0];
const dictionary = new URLSearchParams(location.search).get('lang') === 'zh' ? dicts.zh : dicts.en;
// ShortcutHost 的服务是可选的：没有 shortcuts 的宿主回退到默认键帽。
const host = { get: () => undefined };
const Section = makePetConfigSection(
  {
    h: jsx,
    useState,
    useEffect,
    useRef,
    useCallback,
    t: (key) => dictionary[key] ?? dicts.en[key],
  },
  host,
);
createRoot(document.getElementById('root')).render(jsx(Section, {}));
