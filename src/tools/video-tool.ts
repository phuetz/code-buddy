import { UnifiedVfsRouter } from '../services/vfs/unified-vfs-router.js';
import path from 'path';
import fs from 'fs';
import { spawn } from 'child_process';
import { ToolResult, getErrorMessage } from '../types/index.js';
import { resolveSessionPath, sessionDirectory, resolveWorkspaceOutputPath } from '../workspace/workspace-isolation.js';

interface FFProbeStream {
  codec_type: string;
  codec_name?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
}

interface FFProbeData {
  streams?: FFProbeStream[];
  format?: {
    duration?: string;
    bit_rate?: string;
  };
}

export interface VideoInfo {
  filename: string;
  format: string;
  duration?: number;
  width?: number;
  height?: number;
  fps?: number;
  bitrate?: number;
  codec?: string;
  size: string;
}

export interface FrameExtraction {
  frames: ExtractedFrame[];
  totalFrames: number;
  outputDir: string;
}

export interface ExtractedFrame {
  path: string;
  timestamp: number;
  frameNumber: number;
}

/**
 * Video Tool for processing and analyzing video files
 * Supports frame extraction, metadata reading, and video analysis
 */
export class VideoTool {
  private readonly supportedFormats = ['.mp4', '.mkv', '.avi', '.mov', '.webm', '.flv', '.wmv', '.m4v', '.mpeg', '.mpg'];
  private readonly _maxFileSizeMB = 500; // 500MB max
  private vfs = UnifiedVfsRouter.Instance;

  /**
   * Same write policy as the editor tools: workspace boundary, credential
   * files, `.git`, symlink resolution. Throws when the destination is refused.
   */
  private validateDestination(destination: string): void {
    const validation = this.vfs.resolvePath(destination, sessionDirectory(), 'write');
    if (!validation.valid) throw new Error(validation.error ?? `Destination refused: ${destination}`);
  }

  /** A new output file: validated, and never replaces anything (symlinks included). */
  private async assertNewOutputFile(destination: string): Promise<void> {
    this.validateDestination(destination);
    let exists = true;
    try {
      fs.lstatSync(destination);
    } catch {
      exists = false;
    }
    if (exists || await this.vfs.exists(destination)) {
      throw new Error(`Output already exists, refusing to overwrite: ${destination}. Choose a new output_dir/output_path; existing files are preserved, including in the default directory.`);
    }
  }

  /**
   * Get video file information
   */
  async getInfo(filePath: string): Promise<ToolResult> {
    try {
      const resolvedPath = resolveSessionPath(filePath, 'video');

      if (!await this.vfs.exists(resolvedPath)) {
        return {
          success: false,
          error: `Video file not found: ${filePath}`
        };
      }

      const ext = path.extname(resolvedPath).toLowerCase();
      if (!this.supportedFormats.includes(ext)) {
        return {
          success: false,
          error: `Unsupported video format: ${ext}. Supported: ${this.supportedFormats.join(', ')}`
        };
      }

      const stats = await this.vfs.stat(resolvedPath);

      // Try to get detailed info with ffprobe
      const ffprobeInfo = await this.getFFProbeInfo(resolvedPath);

      const info: VideoInfo = {
        filename: path.basename(filePath),
        format: ext.slice(1).toUpperCase(),
        size: this.formatSize(stats.size),
        ...ffprobeInfo
      };

      return {
        success: true,
        output: this.formatVideoInfo(info),
        data: info
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: `Failed to get video info: ${getErrorMessage(error)}`
      };
    }
  }

  /**
   * Get video info using ffprobe
   */
  private async getFFProbeInfo(filePath: string): Promise<Partial<VideoInfo>> {
    return new Promise((resolve) => {
      const ffprobe = spawn('ffprobe', [
        '-v', 'quiet',
        '-print_format', 'json',
        '-show_format',
        '-show_streams',
        filePath
      ]);

      let output = '';
      let _errorOutput = '';

      ffprobe.stdout.on('data', (data) => {
        output += data.toString();
      });

      ffprobe.stderr.on('data', (data) => {
        _errorOutput += data.toString(); // Captured for potential debugging
      });

      ffprobe.on('close', (code) => {
        if (code !== 0 || !output) {
          resolve({});
          return;
        }

        try {
          const data = JSON.parse(output) as FFProbeData;
          const videoStream = data.streams?.find((s: FFProbeStream) => s.codec_type === 'video');
          const format = data.format;

          const info: Partial<VideoInfo> = {};

          if (format?.duration) {
            info.duration = parseFloat(format.duration);
          }

          if (videoStream) {
            info.width = videoStream.width;
            info.height = videoStream.height;
            info.codec = videoStream.codec_name;

            if (videoStream.r_frame_rate) {
              const [num, den] = videoStream.r_frame_rate.split('/');
              if (num !== undefined && den !== undefined) {
                info.fps = Math.round(parseInt(num) / parseInt(den));
              }
            }
          }

          if (format?.bit_rate) {
            info.bitrate = Math.round(parseInt(format.bit_rate) / 1000);
          }

          resolve(info);
        } catch {
          resolve({});
        }
      });

      ffprobe.on('error', () => {
        resolve({});
      });

      // Timeout after 10 seconds
      setTimeout(() => {
        ffprobe.kill();
        resolve({});
      }, 10000);
    });
  }

  /**
   * Extract frames from video
   */
  async extractFrames(
    filePath: string,
    options: {
      interval?: number; // Seconds between frames
      count?: number; // Total frames to extract
      timestamps?: number[]; // Specific timestamps
      outputDir?: string;
      format?: 'jpg' | 'png';
    } = {}
  ): Promise<ToolResult> {
    try {
      const resolvedPath = resolveSessionPath(filePath, 'video');

      if (!await this.vfs.exists(resolvedPath)) {
        return {
          success: false,
          error: `Video file not found: ${filePath}`
        };
      }

      const ext = path.extname(resolvedPath).toLowerCase();
      if (!this.supportedFormats.includes(ext)) {
        return {
          success: false,
          error: `Unsupported video format: ${ext}`
        };
      }

      // Check for ffmpeg
      const ffmpegAvailable = await this.checkFFmpeg();
      if (!ffmpegAvailable) {
        return {
          success: false,
          error: 'ffmpeg is required for frame extraction. Please install ffmpeg.'
        };
      }

      const outputDir = options.outputDir
        ? path.resolve(sessionDirectory(), options.outputDir)
        : resolveWorkspaceOutputPath('.codebuddy', 'frames', path.basename(filePath, ext));
      this.validateDestination(outputDir);
      await this.vfs.ensureDir(outputDir);
      this.validateDestination(outputDir);

      const format = options.format || 'jpg';
      const frames: ExtractedFrame[] = [];

      if (options.timestamps && options.timestamps.length > 0) {
        // Extract specific timestamps
        for (const [i, timestamp] of options.timestamps.entries()) {
          const outputPath = path.join(outputDir, `frame_${i + 1}.${format}`);
          await this.assertNewOutputFile(outputPath);
          await this.extractFrameAtTimestamp(resolvedPath, timestamp, outputPath);
          frames.push({
            path: outputPath,
            timestamp,
            frameNumber: i + 1
          });
        }
      } else {
        // Extract frames at intervals
        const videoInfo = await this.getFFProbeInfo(resolvedPath);
        const duration = videoInfo.duration || 60;

        let interval = options.interval || 10;
        let count = options.count || Math.min(10, Math.ceil(duration / interval));

        if (options.count) {
          interval = duration / count;
        }

        for (let i = 0; i < count; i++) {
          const timestamp = i * interval;
          if (timestamp >= duration) break;

          const outputPath = path.join(outputDir, `frame_${i + 1}.${format}`);
          await this.assertNewOutputFile(outputPath);
          await this.extractFrameAtTimestamp(resolvedPath, timestamp, outputPath);
          frames.push({
            path: outputPath,
            timestamp,
            frameNumber: i + 1
          });
        }
      }

      const result: FrameExtraction = {
        frames,
        totalFrames: frames.length,
        outputDir
      };

      return {
        success: true,
        output: this.formatFrameExtraction(result),
        data: result
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: `Frame extraction failed: ${getErrorMessage(error)}`
      };
    }
  }

  /**
   * Extract a single frame at a specific timestamp
   */
  private extractFrameAtTimestamp(videoPath: string, timestamp: number, outputPath: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const ffmpeg = spawn('ffmpeg', [
        '-n',
        '-ss', timestamp.toString(),
        '-i', videoPath,
        '-vframes', '1',
        '-q:v', '2',
        outputPath
      ]);

      ffmpeg.on('close', (code) => {
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(`ffmpeg exited with code ${code}`));
        }
      });

      ffmpeg.on('error', reject);

      // Timeout after 30 seconds
      setTimeout(() => {
        ffmpeg.kill();
        reject(new Error('Frame extraction timeout'));
      }, 30000);
    });
  }

  /**
   * Create a thumbnail from video
   */
  async createThumbnail(filePath: string, timestamp: number = 1, outputPath?: string): Promise<ToolResult> {
    try {
      const resolvedPath = resolveSessionPath(filePath, 'video');

      if (!await this.vfs.exists(resolvedPath)) {
        return {
          success: false,
          error: `Video file not found: ${filePath}`
        };
      }

      const ffmpegAvailable = await this.checkFFmpeg();
      if (!ffmpegAvailable) {
        return {
          success: false,
          error: 'ffmpeg is required for thumbnail creation.'
        };
      }

      const ext = path.extname(resolvedPath);
      const thumbPath = outputPath
        ? path.resolve(sessionDirectory(), outputPath)
        : resolvedPath.replace(ext, '_thumb.jpg');
      await this.assertNewOutputFile(thumbPath);

      await this.extractFrameAtTimestamp(resolvedPath, timestamp, thumbPath);

      return {
        success: true,
        output: `Thumbnail created: ${thumbPath}`,
        data: { path: thumbPath, timestamp }
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: `Thumbnail creation failed: ${getErrorMessage(error)}`
      };
    }
  }

  /**
   * Extract audio from video
   */
  async extractAudio(filePath: string, outputPath?: string): Promise<ToolResult> {
    try {
      const resolvedPath = resolveSessionPath(filePath, 'video');

      if (!await this.vfs.exists(resolvedPath)) {
        return {
          success: false,
          error: `Video file not found: ${filePath}`
        };
      }

      const ffmpegAvailable = await this.checkFFmpeg();
      if (!ffmpegAvailable) {
        return {
          success: false,
          error: 'ffmpeg is required for audio extraction.'
        };
      }

      const ext = path.extname(resolvedPath);
      const audioPath = outputPath
        ? path.resolve(sessionDirectory(), outputPath)
        : resolvedPath.replace(ext, '.mp3');
      await this.assertNewOutputFile(audioPath);

      return new Promise((resolve) => {
        const ffmpeg = spawn('ffmpeg', [
          '-n',
          '-i', resolvedPath,
          '-vn',
          '-acodec', 'libmp3lame',
          '-q:a', '2',
          audioPath
        ], { stdio: ['ignore', 'ignore', 'ignore'] });

        let settled = false;
        let timedOut = false;
        const timeout = setTimeout(() => {
          if (!settled) {
            timedOut = true;
            ffmpeg.kill('SIGKILL');
          }
        }, 120000);

        ffmpeg.on('close', (code) => {
          if (!settled) {
            settled = true;
            clearTimeout(timeout);
            if (timedOut) {
              resolve({ success: false, error: 'Audio extraction timed out after 120s' });
            } else if (code === 0) {
              resolve({
                success: true,
                output: `Audio extracted to: ${audioPath}`,
                data: { path: audioPath }
              });
            } else {
              resolve({
                success: false,
                error: `Audio extraction failed with code ${code}`
              });
            }
          }
        });

        ffmpeg.on('error', (err) => {
          if (!settled) {
            settled = true;
            clearTimeout(timeout);
            resolve({
              success: false,
              error: `Audio extraction error: ${err.message}`
            });
          }
        });
      });
    } catch (error: unknown) {
      return {
        success: false,
        error: `Audio extraction failed: ${getErrorMessage(error)}`
      };
    }
  }

  /**
   * Check if ffmpeg is available
   */
  private async checkFFmpeg(): Promise<boolean> {
    return new Promise((resolve) => {
      const ffmpeg = spawn('ffmpeg', ['-version'], { stdio: ['ignore', 'ignore', 'ignore'] });
      const timeout = setTimeout(() => ffmpeg.kill('SIGKILL'), 5_000);

      ffmpeg.on('close', (code) => {
        clearTimeout(timeout);
        resolve(code === 0);
      });

      ffmpeg.on('error', () => {
        clearTimeout(timeout);
        resolve(false);
      });
    });
  }

  /**
   * List video files in directory
   */
  async listVideos(dirPath: string = '.'): Promise<ToolResult> {
    try {
      const resolvedPath = resolveSessionPath(dirPath, 'video');

      if (!await this.vfs.exists(resolvedPath)) {
        return {
          success: false,
          error: `Directory not found: ${dirPath}`
        };
      }

      const entries = await this.vfs.readDirectory(resolvedPath);
      const videos = entries.filter(e => {
        if (!e.isFile) return false;
        const ext = path.extname(e.name).toLowerCase();
        return this.supportedFormats.includes(ext);
      });

      if (videos.length === 0) {
        return {
          success: true,
          output: `No video files found in ${dirPath}`
        };
      }

      const listPromises = videos.map(async video => {
        const fullPath = path.join(resolvedPath, video.name);
        const stats = await this.vfs.stat(fullPath);
        return `  🎬 ${video.name} (${this.formatSize(stats.size)})`;
      });

      const videoList = (await Promise.all(listPromises)).join('\n');

      return {
        success: true,
        output: `Video files in ${dirPath}:\n${videoList}`
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: `Failed to list videos: ${getErrorMessage(error)}`
      };
    }
  }

  /**
   * Check if file is a video
   */
  isVideo(filePath: string): boolean {
    const ext = path.extname(filePath).toLowerCase();
    return this.supportedFormats.includes(ext);
  }

  /**
   * Format file size
   */
  private formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  /**
   * Format duration
   */
  private formatDuration(seconds: number): string {
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const secs = Math.floor(seconds % 60);

    if (hours > 0) {
      return `${hours}:${minutes.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
    }
    return `${minutes}:${secs.toString().padStart(2, '0')}`;
  }

  /**
   * Format video info for display
   */
  private formatVideoInfo(info: VideoInfo): string {
    const lines = [
      `🎬 Video: ${info.filename}`,
      `   Format: ${info.format}`,
      `   Size: ${info.size}`
    ];

    if (info.duration) {
      lines.push(`   Duration: ${this.formatDuration(info.duration)}`);
    }
    if (info.width && info.height) {
      lines.push(`   Resolution: ${info.width}x${info.height}`);
    }
    if (info.fps) {
      lines.push(`   Frame Rate: ${info.fps} fps`);
    }
    if (info.codec) {
      lines.push(`   Codec: ${info.codec}`);
    }
    if (info.bitrate) {
      lines.push(`   Bitrate: ${info.bitrate} kbps`);
    }

    return lines.join('\n');
  }

  /**
   * Format frame extraction result
   */
  private formatFrameExtraction(result: FrameExtraction): string {
    const lines = [
      `🎞️ Extracted ${result.totalFrames} frames`,
      `   Output directory: ${result.outputDir}`,
      ''
    ];

    for (const frame of result.frames) {
      lines.push(`   Frame ${frame.frameNumber}: ${this.formatDuration(frame.timestamp)} -> ${path.basename(frame.path)}`);
    }

    return lines.join('\n');
  }
}
