# SuperSplat Editor

## Local Development

To initialize a local development environment for SuperSplat, ensure you have [Node.js](https://nodejs.org/) 18 or later installed. Follow these steps:

1. Clone the repository:

   ```sh
   git clone https://github.com/knight-hollow/SuperSplat-Integration.git
   cd SuperSplat-Integration
   git checkout webcodec-based-decoder-integration
   ```

2. Install dependencies:

   ```sh
   npm.cmd ci
   npm.cmd run build
   ```

3. Build SuperSplat and start a local web server:

   ```sh
   npm.cmd run gs4:dev
   ```


4. Navigate to `http://localhost:3000`

When changes to the source are detected, SuperSplat is rebuilt automatically. Simply refresh your browser to see your changes.

## GS4 / V-PCC Web Demo

A sequence selector offers three release-26.1 sequences at two rate points each.
Selecting an entry downloads the hosted `.bin` and runs it through the existing
import path (V3C parser WASM, WebCodecs HEVC decoding, GS4 reconstruction WASM,
GSplatData, renderer). It is shown on start-up and can be disabled with
`?gs4Demo=0`; drag-and-drop and ordinary PLY import are unaffected.

The bitstreams are not stored in this repository. Configure where they are hosted
in `src/vpcc/gs4-demo-config.ts`, or override per session with
`?gs4DemoAssetBase=<url>`. See [docs/demo-deployment.md](docs/demo-deployment.md)
for local asset serving, GitHub Release asset layout and GitHub Pages deployment.


## GS4 Encoder Building

Clone the repository:

   ```sh
   git clone https://git.mpeg.expert/kondrad/mpeg-pcc-tmc2
   cd mpeg-pcc-tmc2
   git checkout Release-26.1
   ```
Build the mpeg-pcc-tmc2 

### OSX
   ```sh
   mkdir build
   cd build
   cmake .. 
   cmake --build . --config Release --parallel 8
   ```

### Linux
   ```sh
   mkdir build
   cd build
   cmake .. 
   cmake --build . --config Release --parallel 8
   ```

### Windows
   ```sh
   md build
   cd build
   cmake .. 
   cmake --build . --config Release --parallel 8
   ```

### Encode
   Copy the original configuration:

   ```Copy-Item 
   ` "\mpeg-pcc-tmc2\cfg\gs4\gs-pack-attributes.cfg" ` 
   "\mpeg-pcc-tmc2\cfg\gs4\gs-pack-attributes-cols8.cfg"
   ```
   Then open:

   \mpeg-pcc-tmc2\cfg\gs4\gs-pack-attributes-cols8.cfg

   Change:

   packedMapColumnsCount           : 4,4

   to:

   packedMapColumnsCount           : 4,8

   ``` powershell
   & "D:\Internship\VPCC\tmc2-8bit\mpeg-pcc-tmc2\bin\Release\PccGs4AppEncoder.exe" `
  --uncompressedDataPath="D:\Internship\GS\data\bartender_semitracked\plys\frame_0000.ply" `
  --configurationFolder="D:\Internship\VPCC\tmc2-8bit\mpeg-pcc-tmc2\cfg\gs4\" `
  --config="D:\Internship\VPCC\tmc2-8bit\mpeg-pcc-tmc2\cfg\gs4\gs-main-common.cfg" `
  --config="D:\Internship\VPCC\tmc2-8bit\mpeg-pcc-tmc2\cfg\gs4\gs-pack-attributes-cols8.cfg" `
  --config="D:\Internship\VPCC\tmc2-8bit\mpeg-pcc-tmc2\cfg\gs4\rate\r01\encoder.cfg" `
  --startFrameNumber=0000 `
  --frameCount=3 `
  --compressedStreamPath="D:\Internship\VPCC\Result\bartender_semitracked\test8bit3_cols8\sequence.bin" `
  --shMappingMode=1 `
  --implicitPacking=1 `
  --gsdTransform2dPresentFlag=1 `
  --dataAdaptiveShTransformEnabled=1 `
  --adaptivePcaEnabled=0 `
  --gsdPcaDcFlag=1 `
  --enableShNonUniformQuantization=1 `
  --enableScaleNonUniformQuantization=1 `
  --shPredictionEnabled=0 `
  --enableScalePowerTransform=1 `
  --enableOpacityNonUniformQuantization=1 `
  --enableShDimensionReduction=0 `
  --keepIntermediateFiles=0
   ```

   Remember to change the path to your own.

### Decode
   ```sh
   ./bin/PccAppDecoder.exe \
    --compressedStreamPath=/path/to/compressed_file.bin\
    --reconstructedDataPath=/path/to/Decode/frame_0000.decoded.ply \
    --computeMetrics=0 --computeChecksum=0 \
   ```
