export class DicomParseError extends Error {
  constructor(
    message: string,
    public readonly code: string = 'PARSE_ERROR'
  ) {
    super(message)
    this.name = 'DicomParseError'
  }
}

export class WaveformDecodeError extends Error {
  constructor(
    message: string,
    public readonly code: string = 'CORRUPT_WAVEFORM'
  ) {
    super(message)
    this.name = 'WaveformDecodeError'
  }
}
