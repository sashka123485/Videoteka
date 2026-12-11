
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ffmpeg = require('ffmpeg-static');
const ffprobe = require('ffprobe-static').path;

function run(command, args) {
  return new Promise((resolve, reject) => {
    const process = spawn(command, args);
    let output = '';
    let error = '';

    process.stdout.on('data', data => {
      output += data.toString();
    });

    process.stderr.on('data', data => {
      error += data.toString();
    });

    process.on('error', reject);

    process.on('close', code => {
      if (code === 0) {
        resolve(output.trim());
      } else {
        reject(new Error(error || `Process exited: ${code}`));
      }
    });
  });
}

async function generateCover(videoPath) {
  if (!fs.existsSync(videoPath)) {
    throw new Error('Видео не найдено');
  }

  const durationOutput = await run(ffprobe, [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1',
    videoPath
  ]);

  const duration = Number(durationOutput);

  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error('Не удалось определить длительность видео');
  }

  // Кадр на 5-й секунде.
  // Для коротких видео берём последний доступный момент.
  const timestamp = Math.max(
    0,
    Math.min(5, duration - 0.1)
  );

  const coverPath = path.join(
    os.tmpdir(),
    `videoteka-cover-${Date.now()}-${Math.random()
      .toString(36).slice(2)}.jpg`
  );

  await run(ffmpeg, [
    '-y',
    '-ss', String(timestamp),
    '-i', videoPath,
    '-frames:v', '1',
    '-q:v', '2',
    '-vf', 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2',
    coverPath
  ]);

  if (!fs.existsSync(coverPath)) {
    throw new Error('Не удалось создать обложку');
  }

  return coverPath;
}

module.exports = {
  generateCover
};
