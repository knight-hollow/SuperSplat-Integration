import type { GSplatData } from 'playcanvas';

type VpccImportFile = {
    filename: string;
    url?: string;
    contents?: File;
    /**
     * 直连渲染路径下已经构造完成的 GSplatData。
     * 一旦存在，file-handler 会绕过 splat-transform 的 PLY 二次解析。
     */
    gsplatData?: GSplatData;
    /**
     * Decoded dynamic sequence frames. When present, file-handler routes the
     * result into the VPCC timeline sequence player instead of importing a
     * single static splat.
     */
    sequenceFrames?: GSplatData[];
};

export type { VpccImportFile };
