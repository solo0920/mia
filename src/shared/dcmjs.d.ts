declare module 'dcmjs' {
  interface DicomDictionaryEntry {
    tag: string
    vr: string
    vm: string
    name: string
  }
  interface DicomMetaDictionary {
    dictionary: Record<string, DicomDictionaryEntry | undefined>
    nameMap: Record<string, DicomDictionaryEntry | undefined>
  }
  const dcmjs: {
    data: {
      DicomMetaDictionary: DicomMetaDictionary
      DicomDict: new (meta: Record<string, unknown>) => {
        dict: Record<string, unknown>
        write(): ArrayBuffer
      }
      DicomMessage: {
        read(buffer: ArrayBuffer | Uint8Array): unknown
        write(value: unknown): ArrayBuffer
      }
    }
  }
  export default dcmjs
}
