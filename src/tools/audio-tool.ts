import { modelHttp } from '../providers/model-http.js';
import { assertAddressAllowed } from '../providers/address-key.js';
import { resolveSessionPath } from '../workspace/workspace-isolation.js';
import { UnifiedVfsRouter } from '../services/vfs/unified-vfs-router.js';
import path from 'path';
import { Readable } from 'stream';
import { ToolResult, getErrorMessage } from '../types/index.js';

export interface AudioInfo {
  filename: string;
  format: string;
  duration?: number;
  sampleRate?: number;
  channels?: number;
  bitrate?: number;
  size: string;
}

export interface TranscriptionResult {
  text: string;
  language?: string;
  confidence?: number;
  segments?: TranscriptionSegment[];
}

export interface TranscriptionSegment {
  start: number;
  end: number;
  text: string;
}

/**
 * Audio Tool for processing and analyzing audio files
 * Supports transcription via external APIs and local analysis
 */
export class AudioTool {
  private readonly supportedFormats = ['.mp3', '.wav', '.ogg', '.m4a', '.flac', '.aac', '.wma', '.webm'];
  private readonly maxFileSizeMB = 100; // 100MB max
  private vfs = UnifiedVfsRouter.Instance;

  /**
   * Get audio file information
   */
  async getInfo(filePath: string): Promise<ToolResult> {
    try {
      const resolvedPath = resolveSessionPath(filePath, 'audio');

      if (!await this.vfs.exists(resolvedPath)) {
        return {
          success: false,
          error: `Audio file not found: ${filePath}`
        };
      }

      const ext = path.extname(resolvedPath).toLowerCase();
      if (!this.supportedFormats.includes(ext)) {
        return {
          success: false,
          error: `Unsupported audio format: ${ext}. Supported: ${this.supportedFormats.join(', ')}`
        };
      }

      const stats = await this.vfs.stat(resolvedPath);
      const buffer = await this.vfs.readFileBuffer(resolvedPath);

      const info: AudioInfo = {
        filename: path.basename(filePath),
        format: ext.slice(1).toUpperCase(),
        size: this.formatSize(stats.size)
      };

      // Try to extract metadata based on format
      if (ext === '.wav') {
        const wavInfo = this.parseWavHeader(buffer);
        Object.assign(info, wavInfo);
      } else if (ext === '.mp3') {
        const mp3Info = this.parseMp3Header(buffer);
        Object.assign(info, mp3Info);
      }

      return {
        success: true,
        output: this.formatAudioInfo(info),
        data: info
      };
    } catch (error) {
      return {
        success: false,
        error: `Failed to get audio info: ${getErrorMessage(error)}`
      };
    }
  }

  /**
   * Parse WAV file header
   */
  private parseWavHeader(buffer: Buffer): Partial<AudioInfo> {
    try {
      if (buffer.toString('ascii', 0, 4) !== 'RIFF') {
        return {};
      }

      const channels = buffer.readUInt16LE(22);
      const sampleRate = buffer.readUInt32LE(24);
      const byteRate = buffer.readUInt32LE(28);
      const _bitsPerSample = buffer.readUInt16LE(34);
      const dataSize = buffer.readUInt32LE(40);

      const duration = dataSize / byteRate;
      const bitrate = Math.round(byteRate * 8 / 1000);

      return {
        sampleRate,
        channels,
        bitrate,
        duration: Math.round(duration * 100) / 100
      };
    } catch {
      return {};
    }
  }

  /**
   * Parse MP3 file header (basic)
   */
  private parseMp3Header(buffer: Buffer): Partial<AudioInfo> {
    try {
      // Look for MP3 frame sync
      let offset = 0;
      while (offset < buffer.length - 4) {
        const byte0 = buffer[offset];
        const byte1 = buffer[offset + 1];
        if (byte0 === 0xFF && byte1 !== undefined && (byte1 & 0xE0) === 0xE0) {
          // Found frame sync
          const header = buffer.readUInt32BE(offset);

          // Extract bitrate index and sample rate index
          const bitrateIndex = (header >> 12) & 0x0F;
          const sampleRateIndex = (header >> 10) & 0x03;
          const channelMode = (header >> 6) & 0x03;

          // Bitrate table for MPEG Audio Layer III
          const bitrates = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
          const sampleRates = [44100, 48000, 32000, 0];

          // bitrateIndex is masked to 0..15 and sampleRateIndex to 0..3, so the
          // lookups are always in-bounds; ?? 0 matches the tables' own invalid sentinel.
          const bitrate = bitrates[bitrateIndex] ?? 0;
          const sampleRate = sampleRates[sampleRateIndex] ?? 0;
          const channels = channelMode === 3 ? 1 : 2;

          // Estimate duration
          const duration = buffer.length * 8 / (bitrate * 1000);

          return {
            bitrate,
            sampleRate,
            channels,
            duration: Math.round(duration * 100) / 100
          };
        }
        offset++;
      }
      return {};
    } catch {
      return {};
    }
  }

  /**
   * Transcribe audio using Whisper API (if available)
   */
  async transcribe(filePath: string, options: { language?: string; prompt?: string } = {}): Promise<ToolResult> {
    try {
      const resolvedPath = resolveSessionPath(filePath, 'audio');

      if (!await this.vfs.exists(resolvedPath)) {
        return {
          success: false,
          error: `Audio file not found: ${filePath}`
        };
      }

      const ext = path.extname(resolvedPath).toLowerCase();
      if (!this.supportedFormats.includes(ext)) {
        return {
          success: false,
          error: `Unsupported audio format: ${ext}`
        };
      }

      const stats = await this.vfs.stat(resolvedPath);
      const fileSizeMB = stats.size / (1024 * 1024);
      if (fileSizeMB > this.maxFileSizeMB) {
        return {
          success: false,
          error: `Audio file too large: ${fileSizeMB.toFixed(2)}MB. Max: ${this.maxFileSizeMB}MB`
        };
      }

      // Check for OpenAI API key (Whisper)
      const openaiKey = process.env.OPENAI_API_KEY;
      if (openaiKey) {
        return await this.transcribeWithWhisper(resolvedPath, openaiKey, options);
      }

      // Check for CodeBuddy API (if it supports transcription)
      const codebuddyKey = process.env.GROK_API_KEY;
      if (codebuddyKey) {
        // Grok doesn't natively support audio transcription yet
        // Return instruction for user
        return {
          success: false,
          error: 'Audio transcription requires OpenAI API key (OPENAI_API_KEY). Set it in your environment or .env file to enable Whisper transcription.'
        };
      }

      return {
        success: false,
        error: 'No transcription API available. Set OPENAI_API_KEY for Whisper transcription.'
      };
    } catch (error) {
      return {
        success: false,
        error: `Transcription failed: ${getErrorMessage(error)}`
      };
    }
  }

  /**
   * Transcribe using OpenAI Whisper API
   */
  private async transcribeWithWhisper(
    filePath: string,
    apiKey: string,
    options: { language?: string; prompt?: string }
  ): Promise<ToolResult> {
    const FormData = (await import('form-data')).default;

    const form = new FormData();
    const buffer = await this.vfs.readFileBuffer(filePath);
    form.append('file', Readable.from(buffer), { filename: path.basename(filePath) });
    form.append('model', 'whisper-1');

    if (options.language) {
      form.append('language', options.language);
    }
    if (options.prompt) {
      form.append('prompt', options.prompt);
    }
    form.append('response_format', 'verbose_json');

    try {
      assertAddressAllowed(undefined, undefined, 'voice transcription');
      const response = await modelHttp.post(
        'https://api.openai.com/v1/audio/transcriptions',
        form,
        {
          maxRedirects: 0,
          headers: {
            'Authorization': `Bearer ${apiKey}`,
            ...form.getHeaders()
          },
          timeout: 300000, // 5 minutes
          maxContentLength: Infinity,
          maxBodyLength: Infinity
        }
      );

      const result: TranscriptionResult = {
        text: response.data.text,
        language: response.data.language,
        segments: response.data.segments?.map((seg: { start: number; end: number; text: string }) => ({
          start: seg.start,
          end: seg.end,
          text: seg.text
        }))
      };

      return {
        success: true,
        output: this.formatTranscription(result, filePath),
        data: result
      };
    } catch (error) {
      // Handle axios error response structure
      const axiosError = error as { response?: { data?: { error?: { message?: string } } } };
      const errorMsg = axiosError.response?.data?.error?.message || getErrorMessage(error);
      return {
        success: false,
        error: `Whisper transcription failed: ${errorMsg}`
      };
    }
  }

  /**
   * Convert audio to base64
   */
  async toBase64(filePath: string): Promise<ToolResult> {
    try {
      const resolvedPath = resolveSessionPath(filePath, 'audio');

      if (!await this.vfs.exists(resolvedPath)) {
        return {
          success: false,
          error: `Audio file not found: ${filePath}`
        };
      }

      const ext = path.extname(resolvedPath).toLowerCase();
      const buffer = await this.vfs.readFileBuffer(resolvedPath);
      const base64 = buffer.toString('base64');

      const mimeTypes: Record<string, string> = {
        '.mp3': 'audio/mpeg',
        '.wav': 'audio/wav',
        '.ogg': 'audio/ogg',
        '.m4a': 'audio/mp4',
        '.flac': 'audio/flac',
        '.aac': 'audio/aac',
        '.wma': 'audio/x-ms-wma',
        '.webm': 'audio/webm'
      };

      return {
        success: true,
        output: `Audio converted to base64 (${base64.length} characters)`,
        data: {
          base64,
          mediaType: mimeTypes[ext] || 'audio/mpeg',
          filename: path.basename(filePath)
        }
      };
    } catch (error) {
      return {
        success: false,
        error: `Failed to convert audio to base64: ${getErrorMessage(error)}`
      };
    }
  }

  /**
   * List audio files in directory
   */
  async listAudioFiles(dirPath: string = '.'): Promise<ToolResult> {
    try {
      const resolvedPath = resolveSessionPath(dirPath, 'audio');

      if (!await this.vfs.exists(resolvedPath)) {
        return {
          success: false,
          error: `Directory not found: ${dirPath}`
        };
      }

      const entries = await this.vfs.readDirectory(resolvedPath);
      const audioFiles = entries.filter(e => {
        if (!e.isFile) return false;
        const ext = path.extname(e.name).toLowerCase();
        return this.supportedFormats.includes(ext);
      });

      if (audioFiles.length === 0) {
        return {
          success: true,
          output: `No audio files found in ${dirPath}`
        };
      }

      const audioListPromises = audioFiles.map(async entry => {
        const fullPath = path.join(resolvedPath, entry.name);
        const stats = await this.vfs.stat(fullPath);
        return `  🎵 ${entry.name} (${this.formatSize(stats.size)})`;
      });
      
      const audioList = (await Promise.all(audioListPromises)).join('\n');

      return {
        success: true,
        output: `Audio files in ${dirPath}:\n${audioList}`
      };
    } catch (error) {
      return {
        success: false,
        error: `Failed to list audio files: ${getErrorMessage(error)}`
      };
    }
  }

  /**
   * Check if file is an audio file
   */
  isAudio(filePath: string): boolean {
    const ext = path.extname(filePath).toLowerCase();
    return this.supportedFormats.includes(ext);
  }

  /**
   * Format file size
   */
  private formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  /**
   * Format audio info for display
   */
  private formatAudioInfo(info: AudioInfo): string {
    const lines = [
      `🎵 Audio: ${info.filename}`,
      `   Format: ${info.format}`,
      `   Size: ${info.size}`
    ];

    if (info.duration) {
      const minutes = Math.floor(info.duration / 60);
      const seconds = Math.round(info.duration % 60);
      lines.push(`   Duration: ${minutes}:${seconds.toString().padStart(2, '0')}`);
    }
    if (info.sampleRate) {
      lines.push(`   Sample Rate: ${info.sampleRate} Hz`);
    }
    if (info.channels) {
      lines.push(`   Channels: ${info.channels} (${info.channels === 1 ? 'Mono' : 'Stereo'})`);
    }
    if (info.bitrate) {
      lines.push(`   Bitrate: ${info.bitrate} kbps`);
    }

    return lines.join('\n');
  }

  /**
   * Format transcription for display
   */
  private formatTranscription(result: TranscriptionResult, filePath: string): string {
    const lines = [
      `🎤 Transcription: ${path.basename(filePath)}`
    ];

    if (result.language) {
      lines.push(`   Language: ${result.language}`);
    }

    lines.push('');
    lines.push('--- Transcript ---');
    lines.push(result.text);

    if (result.segments && result.segments.length > 0) {
      lines.push('');
      lines.push('--- Segments ---');
      for (const seg of result.segments.slice(0, 10)) {
        const startTime = this.formatTime(seg.start);
        const endTime = this.formatTime(seg.end);
        lines.push(`[${startTime} -> ${endTime}] ${seg.text}`);
      }
      if (result.segments.length > 10) {
        lines.push(`... and ${result.segments.length - 10} more segments`);
      }
    }

    return lines.join('\n');
  }

  /**
   * Format time in MM:SS format
   */
  private formatTime(seconds: number): string {
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  }
}
