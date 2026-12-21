import type { LoadedConfig } from '../core/config.js';
import type { PlatformProvider } from '../core/types.js';
import { DockerSandboxProvider } from './docker.js';
import { createGenericPlatformProvider } from './generic.js';
import { createLinuxPlatformProvider } from './linux.js';
import { createMacOSPlatformProvider } from './macos.js';
import {
  createWindowsPlatformProvider,
  WindowsRestrictedSandboxProvider,
} from './windows.js';

export function createPlatformProvider(config: LoadedConfig): PlatformProvider {
  let provider: PlatformProvider;

  if (config.platform.os === 'macos' && process.platform === 'darwin') {
    provider = createMacOSPlatformProvider(
      config.platform.sandbox_provider === 'macos_seatbelt',
    );
  } else if (config.platform.os === 'linux' && process.platform === 'linux') {
    provider = createLinuxPlatformProvider({
      useBwrap: config.platform.sandbox_provider === 'linux_bwrap',
      useNvml: config.platform.resource_monitor === 'nvidia_nvml',
    });
  } else if (config.platform.os === 'windows' && process.platform === 'win32') {
    provider = createWindowsPlatformProvider(
      config.platform.sandbox_provider === 'windows_restricted',
    );
  } else {
    provider = createGenericPlatformProvider();
  }

  if (config.platform.sandbox_provider === 'docker') {
    return {
      ...provider,
      sandbox: new DockerSandboxProvider(),
    };
  }

  if (
    config.platform.sandbox_provider === 'windows_restricted' &&
    provider.sandbox.name !== 'windows_restricted'
  ) {
    return {
      ...provider,
      sandbox: new WindowsRestrictedSandboxProvider(),
    };
  }

  return provider;
}
