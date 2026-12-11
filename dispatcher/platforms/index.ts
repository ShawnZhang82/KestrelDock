import type { LoadedConfig } from '../core/config.js';
import type { PlatformProvider } from '../core/types.js';
import { createGenericPlatformProvider } from './generic.js';
import { createMacOSPlatformProvider } from './macos.js';

export function createPlatformProvider(config: LoadedConfig): PlatformProvider {
  if (config.platform.os === 'macos' && process.platform === 'darwin') {
    return createMacOSPlatformProvider(config.platform.sandbox_provider === 'macos_seatbelt');
  }
  return createGenericPlatformProvider();
}
