// Starting tasks use the platform's objects and approval flow. Missing engineering data is requested explicitly.
export interface Starter { icon: string; title: string; result: string; prompt: string }

export const STARTERS: { label: string; icon: string; tasks: Starter[] }[] = [
  {
    label: '载流量研究', icon: 'object/study', tasks: [
      { icon: 'calc/ampacity', title: '查看研究结论', result: '保存的结果、来源与适用限制',
        prompt: '解读保存运行，指出最热相、温限和限流瓶颈。' },
      { icon: 'action/compare', title: '改条件、重算并对比', result: '保留原运行，逐项比较变化',
        prompt: '将土壤热阻率改为 1.2 K·m/W，重算并与原运行对比。' },
      { icon:'calc/ampacity', title:'按目标电流选最小截面', result:'全系列候选与共同能力余量',
        prompt: '按目标电流筛选系列中的最小截面，列出共同能力和余量。' },
      { icon:'object/study', title:'有限元复核', result:'基于保存工况准备超算复核方案', prompt:'基于当前保存工况提出有限元热场复核方案。' },
      { icon:'result/report', title:'签发计算书', result:'核对签栏、版次与计算依据', prompt:'以当前保存运行准备正式 PDF 计算书。' },
      { icon:'calc/ampacity', title:'试算土壤与埋深', result:'无需保存的工况预览',
        prompt: '将土壤热阻率试算为 1.6 K·m/W，对比基准电流和负荷点温度。' },
      { icon:'action/compare', title:'比较多个方案与方法', result:'同工程保存运行的量值与交叉校核',
        prompt: '比较本工程的保存方案，列出输入、方法和量值差异。' },
      { icon:'object/study', title:'扫描参数并导出 CSV', result:'共同能力与条件上限',
        prompt: '扫描土壤热阻率，绘制共同能力与条件上限曲线并导出 CSV。' },
      { icon: 'object/study', title: '新建直埋校核', result: '核对输入，批准后计算并出计算书',
        prompt: '新建 600 A 直埋单回校核，并生成计算书。' },
    ],
  },
  {
    label: '电缆型号', icon: 'resource/cable-type', tasks: [
      { icon:'module/rating-table', title:'多工况载流量矩阵', result:'按埋深、热阻率和排列比较，导出 Excel',
        prompt: '按埋深、排列和热阻率生成载流量矩阵，并导出 Excel。' },
      { icon:'module/standard-check', title:'逐层核对国标', result:'断面定位、条款页码和修补提案',
        prompt: '逐层核对结构尺寸和电阻，列出国标条款与缺项。' },
      { icon: 'resource/cable-type', title: '查看结构和主要参数', result: '准确版本、分层尺寸及缺项',
        prompt: '查看型号分层结构、主要参数和来源。' },
      { icon: 'module/standard-check', title: '改结构并出规格书', result: '核对结构改动，生成内部规格书',
        prompt: '将绝缘厚度改为 4.5 mm，核对结构并出规格书。' },
      { icon: 'agent/attach', title: '导入厂家结构表', result: '附上原件，逐步审阅后保存草稿并核对',
        prompt: '导入附上的厂家结构表，预览列映射后入库并核对。' },
    ],
  },
];

export const ALL_STARTERS = STARTERS.flatMap(group => group.tasks);
