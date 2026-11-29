/** Static master data used by the demo seed. All people and organisations are fictional. */

export const MODALITIES = [
  ["MR", "MRI", "MR"], ["CT", "CT", "CT"], ["XR", "X-Ray", "DX"], ["US", "Ultrasound", "US"],
  ["MG", "Mammography", "MG"], ["PET", "PET-CT", "PT"], ["FL", "Fluoroscopy", "RF"], ["DEXA", "DEXA", "BMD"],
] as const;

type Tpl = { code: string; name: string; modality: string; body: string; technique: string; findings: string; impression: string; recommendations?: string };
export const TEMPLATES: Tpl[] = [
  { code: "MRI_BRAIN", name: "MRI Brain", modality: "MR", body: "Brain",
    technique: "Multiplanar multisequence MRI of the brain: T1, T2, FLAIR, DWI/ADC, SWI.",
    findings: "No acute infarct on diffusion-weighted imaging. No intracranial haemorrhage. Grey–white matter differentiation preserved. Ventricles and sulci normal for age. No mass effect or midline shift. Posterior fossa structures unremarkable. Orbits and paranasal sinuses unremarkable.",
    impression: "No acute intracranial abnormality." },
  { code: "MRI_SPINE", name: "MRI Spine", modality: "MR", body: "Spine",
    technique: "Sagittal T1, T2, STIR and axial T2 sequences of the spine.",
    findings: "Vertebral body heights and alignment maintained. Marrow signal normal. Intervertebral discs show normal hydration. No significant disc protrusion, canal or foraminal stenosis. Conus/cord signal normal.",
    impression: "No significant spinal abnormality." },
  { code: "MRI_MSK", name: "MRI Joint", modality: "MR", body: "Joint",
    technique: "Multiplanar PD fat-saturated, T1 and T2 sequences.",
    findings: "Menisci/labrum intact. Cruciate and collateral ligaments intact. Articular cartilage preserved. No joint effusion or marrow oedema.",
    impression: "No internal derangement." },
  { code: "MRI_BODY", name: "MRI Abdomen/Pelvis", modality: "MR", body: "Abdomen",
    technique: "Multiplanar T1, T2, DWI and dynamic post-contrast sequences.",
    findings: "Liver, spleen, pancreas, kidneys and adrenals are normal. No focal lesion. No lymphadenopathy or free fluid.",
    impression: "No significant abnormality." },
  { code: "CT_BRAIN", name: "CT Brain", modality: "CT", body: "Brain",
    technique: "Axial non-contrast CT of the head with bone and soft-tissue reconstructions.",
    findings: "No intracranial haemorrhage, mass or mass effect. Grey–white differentiation preserved. Ventricles normal. No calvarial fracture.",
    impression: "No acute intracranial abnormality." },
  { code: "CT_CHEST", name: "CT Chest", modality: "CT", body: "Chest",
    technique: "Volumetric CT of the chest with multiplanar reconstructions.",
    findings: "Lungs are clear with no consolidation, nodule or interstitial change. No pleural or pericardial effusion. Mediastinal and hilar nodes not enlarged. Airways patent.",
    impression: "Normal CT chest." },
  { code: "CT_ABDOMEN", name: "CT Abdomen & Pelvis", modality: "CT", body: "Abdomen",
    technique: "Portal venous phase CT of the abdomen and pelvis following IV contrast.",
    findings: "Liver, gallbladder, spleen, pancreas, adrenals and kidneys are normal. No hydronephrosis or calculus. Bowel loops normal calibre. No free fluid, free air or lymphadenopathy.",
    impression: "No acute abdominopelvic abnormality." },
  { code: "CT_ANGIO", name: "CT Angiography", modality: "CT", body: "Vascular",
    technique: "CT angiography with bolus tracking and multiplanar/MIP reconstructions.",
    findings: "Opacified vessels are patent without filling defect, stenosis or aneurysm.",
    impression: "No vascular abnormality." },
  { code: "XR_CHEST", name: "X-Ray Chest", modality: "XR", body: "Chest",
    technique: "PA erect chest radiograph.",
    findings: "Lungs are clear. Cardiomediastinal silhouette within normal limits. Costophrenic angles clear. No pneumothorax. Bony thorax intact.",
    impression: "Normal chest radiograph." },
  { code: "XR_GENERAL", name: "X-Ray (general)", modality: "XR", body: "Skeletal",
    technique: "Standard radiographic projections.",
    findings: "No fracture or dislocation. Joint spaces preserved. Bone density normal. Soft tissues unremarkable.",
    impression: "No acute osseous abnormality." },
  { code: "US_ABDOMEN", name: "Ultrasound Abdomen", modality: "US", body: "Abdomen",
    technique: "Real-time grayscale ultrasound of the abdomen.",
    findings: "Liver normal in size and echotexture. Gallbladder normal, no calculi. CBD not dilated. Pancreas, spleen and both kidneys normal. No free fluid.",
    impression: "Normal ultrasound abdomen." },
  { code: "US_DOPPLER", name: "Doppler", modality: "US", body: "Vascular",
    technique: "Grayscale, colour and spectral Doppler evaluation.",
    findings: "Vessels are compressible with normal phasic flow. No intraluminal thrombus. Normal spectral waveforms.",
    impression: "No evidence of deep vein thrombosis / haemodynamically significant stenosis." },
  { code: "US_SMALLPARTS", name: "Ultrasound small parts", modality: "US", body: "Neck",
    technique: "High-frequency linear probe ultrasound.",
    findings: "Normal size and echotexture. No focal nodule. No cervical lymphadenopathy.",
    impression: "Normal study." },
  { code: "MAMMO", name: "Mammography", modality: "MG", body: "Breast",
    technique: "Bilateral CC and MLO digital mammography.",
    findings: "Breast composition: scattered fibroglandular density (ACR B). No suspicious mass, architectural distortion or suspicious calcification. Axillae unremarkable.",
    impression: "BI-RADS 1: Negative.", recommendations: "Routine screening as per age-appropriate guidelines." },
  { code: "PET_WB", name: "PET-CT Whole Body", modality: "PET", body: "Whole body",
    technique: "FDG PET-CT from skull vertex to mid-thigh, 60 min uptake.",
    findings: "Physiological tracer distribution. No abnormal FDG-avid lesion.",
    impression: "No FDG-avid disease." },
  { code: "FLUORO", name: "Fluoroscopy", modality: "FL", body: "GI tract",
    technique: "Real-time fluoroscopic contrast study.",
    findings: "Normal contrast passage. No stricture, leak or filling defect.",
    impression: "Normal study." },
  { code: "DEXA", name: "DEXA", modality: "DEXA", body: "Spine/Hip",
    technique: "Dual-energy X-ray absorptiometry of lumbar spine and proximal femur.",
    findings: "Lumbar spine (L1–L4) T-score -0.6. Femoral neck T-score -0.9.",
    impression: "Bone mineral density within normal range (WHO criteria)." },
];

// code, name, modality, body part, minutes, contrast, prep, template
export const PROCEDURES: [string, string, string, string, number, boolean, boolean, string][] = [
  ["MR-BRN", "MRI Brain (plain)", "MR", "Brain", 30, false, false, "MRI_BRAIN"],
  ["MR-BRNC", "MRI Brain with contrast", "MR", "Brain", 45, true, true, "MRI_BRAIN"],
  ["MR-CSP", "MRI Cervical Spine", "MR", "Cervical spine", 30, false, false, "MRI_SPINE"],
  ["MR-LSP", "MRI Lumbar Spine", "MR", "Lumbar spine", 30, false, false, "MRI_SPINE"],
  ["MR-KNE", "MRI Knee", "MR", "Knee", 30, false, false, "MRI_MSK"],
  ["MR-SHO", "MRI Shoulder", "MR", "Shoulder", 35, false, false, "MRI_MSK"],
  ["MR-ABD", "MRI Abdomen (MRCP)", "MR", "Abdomen", 45, true, true, "MRI_BODY"],
  ["MR-PEL", "MRI Pelvis", "MR", "Pelvis", 40, true, true, "MRI_BODY"],
  ["CT-HEAD", "CT Brain (plain)", "CT", "Brain", 10, false, false, "CT_BRAIN"],
  ["CT-HRCT", "HRCT Chest", "CT", "Chest", 15, false, false, "CT_CHEST"],
  ["CT-CHC", "CT Chest with contrast", "CT", "Chest", 20, true, true, "CT_CHEST"],
  ["CT-ABP", "CT Abdomen & Pelvis with contrast", "CT", "Abdomen", 25, true, true, "CT_ABDOMEN"],
  ["CT-KUB", "CT KUB (plain)", "CT", "Abdomen", 10, false, false, "CT_ABDOMEN"],
  ["CT-CTPA", "CT Pulmonary Angiography", "CT", "Chest", 20, true, true, "CT_ANGIO"],
  ["CT-PNS", "CT Paranasal Sinuses", "CT", "Sinuses", 10, false, false, "CT_BRAIN"],
  ["XR-CHE", "X-Ray Chest PA", "XR", "Chest", 10, false, false, "XR_CHEST"],
  ["XR-KNE", "X-Ray Knee AP/Lateral", "XR", "Knee", 10, false, false, "XR_GENERAL"],
  ["XR-LSP", "X-Ray Lumbar Spine AP/Lateral", "XR", "Lumbar spine", 15, false, false, "XR_GENERAL"],
  ["XR-HND", "X-Ray Hand", "XR", "Hand", 10, false, false, "XR_GENERAL"],
  ["XR-PEL", "X-Ray Pelvis AP", "XR", "Pelvis", 10, false, false, "XR_GENERAL"],
  ["US-ABD", "Ultrasound Abdomen", "US", "Abdomen", 20, false, true, "US_ABDOMEN"],
  ["US-PEL", "Ultrasound Pelvis", "US", "Pelvis", 20, false, true, "US_ABDOMEN"],
  ["US-LLV", "Venous Doppler Lower Limb", "US", "Lower limb", 30, false, false, "US_DOPPLER"],
  ["US-CAR", "Carotid Doppler", "US", "Neck", 30, false, false, "US_DOPPLER"],
  ["US-THY", "Ultrasound Thyroid", "US", "Neck", 15, false, false, "US_SMALLPARTS"],
  ["MG-SCR", "Screening Mammography (bilateral)", "MG", "Breast", 20, false, false, "MAMMO"],
  ["MG-DX", "Diagnostic Mammography", "MG", "Breast", 30, false, false, "MAMMO"],
  ["PET-WB", "PET-CT Whole Body (FDG)", "PET", "Whole body", 60, true, true, "PET_WB"],
  ["FL-BAS", "Barium Swallow", "FL", "Oesophagus", 30, true, true, "FLUORO"],
  ["DX-BMD", "DEXA Bone Densitometry", "DEXA", "Spine/Hip", 20, false, false, "DEXA"],
];

export const PREP: Record<string, string> = {
  contrast: "Fasting 4 hours. Serum creatinine / eGFR within 30 days. Screen for contrast allergy.",
  US: "Fasting 6 hours for abdomen; full bladder for pelvis.",
  PET: "Fasting 6 hours, blood glucose < 200 mg/dL, avoid strenuous exercise 24 hours.",
  MR: "Complete MRI safety screening; remove all metal objects.",
};

// name, subspecialty, modalities, senior, roles, email
export const RADIOLOGISTS: [string, string, string[], boolean, string[], string][] = [
  ["Dr. Meera Iyer", "Neuroradiology", ["MR", "CT"], true, ["DEPT_HEAD"], "head@demo.ris"],
  ["Dr. Arjun Menon", "Body imaging", ["CT", "MR", "PET", "US"], true, ["SENIOR_RADIOLOGIST"], "senior@demo.ris"],
  ["Dr. Kavya Reddy", "Musculoskeletal", ["MR", "XR", "DEXA", "FL"], false, ["RADIOLOGIST"], "radiologist@demo.ris"],
  ["Dr. Sneha Pillai", "Breast imaging", ["MG", "US", "XR"], false, ["PEER_REVIEWER", "RADIOLOGIST"], "reviewer@demo.ris"],
  ["Dr. Rohan Kulkarni", "Chest imaging", ["CT", "XR"], false, ["RADIOLOGIST"], "rohan.kulkarni@demo.ris"],
  ["Dr. Farhan Qureshi", "Neuroradiology", ["MR", "CT"], false, ["RADIOLOGIST"], "farhan.qureshi@demo.ris"],
  ["Dr. Lakshmi Narayan", "Abdominal imaging", ["US", "CT", "FL"], false, ["RADIOLOGIST"], "lakshmi.narayan@demo.ris"],
  ["Dr. Vikram Sethi", "Interventional & body", ["CT", "MR", "PET"], true, ["SENIOR_RADIOLOGIST"], "vikram.sethi@demo.ris"],
  ["Dr. Divya Ramesh", "Women's imaging", ["US", "MG", "DEXA"], false, ["RADIOLOGIST"], "divya.ramesh@demo.ris"],
  ["Dr. Nikhil Bhat", "General radiology", ["XR", "US", "CT"], false, ["RADIOLOGIST"], "nikhil.bhat@demo.ris"],
];

// name, qualifications, home room code, email
export const TECHNICIANS: [string, string[], string, string][] = [
  ["Suresh Gowda", ["MR"], "MRI-1", "tech@demo.ris"],
  ["Priya Das", ["CT", "PET"], "CT-1", "priya.das@demo.ris"],
  ["Anil Thomas", ["XR", "FL"], "XR-1", "anil.thomas@demo.ris"],
  ["Fatima Sheikh", ["US", "MG", "DEXA"], "US-1", "fatima.sheikh@demo.ris"],
  ["Ramesh Yadav", ["MR", "CT", "XR", "PET"], "MRI-2", "ramesh.yadav@demo.ris"],
];

// name, role, email
export const OTHER_USERS: [string, string, string][] = [
  ["Asha Krishnan", "ADMIN", "admin@demo.ris"],
  ["Rahul Verma", "MA", "ma@demo.ris"],
  ["Neha Joshi", "REPORTING_COORDINATOR", "coordinator@demo.ris"],
  ["Sunita Rao", "QA_MANAGER", "qa@demo.ris"],
  ["Karthik Iyengar", "QA_AUDITOR", "auditor@demo.ris"],
  ["Pooja Shetty", "FRONT_DESK", "frontdesk@demo.ris"],
  ["Ravi Shankar", "MANAGEMENT", "management@demo.ris"],
];

// code, name, modality, open, close, buffer, branch index, equipment [code, name, modality, avg]
export const ROOMS: [string, string, string, string, string, number, number, [string, string, string, number][]][] = [
  ["MRI-1", "MRI Suite 1", "MR", "07:00", "21:00", 15, 0, [["MR1", "MRI Scanner 1 (3T)", "MR", 35]]],
  ["MRI-2", "MRI Suite 2", "MR", "08:00", "20:00", 15, 0, [["MR2", "MRI Scanner 2 (1.5T)", "MR", 35]]],
  ["CT-1", "CT Room 1", "CT", "00:00", "23:59", 10, 0, [["CT1", "CT Scanner 1 (128-slice)", "CT", 15]]],
  ["PET-1", "PET-CT Suite", "PET", "08:00", "16:00", 20, 0, [["PET1", "PET-CT Scanner", "PET", 60]]],
  ["XR-1", "General Radiography & Fluoroscopy", "XR", "00:00", "23:59", 5, 0,
    [["XR1", "Digital X-Ray Unit 1", "XR", 10], ["FL1", "Fluoroscopy Unit", "FL", 30]]],
  ["US-1", "Ultrasound & Women's Imaging", "US", "08:00", "20:00", 10, 1,
    [["US1", "Ultrasound Unit 1", "US", 20], ["MG1", "Mammography Unit", "MG", 20], ["DEXA1", "DEXA Scanner", "DEXA", 20]]],
];

export const FIRST_M = ["Aarav", "Vihaan", "Aditya", "Sai", "Arnav", "Ishaan", "Kabir", "Reyansh", "Mohan", "Prakash", "Ganesh", "Imran", "Joseph", "Harish", "Sanjay", "Tarun", "Manoj", "Deepak", "Yusuf", "Naveen"];
export const FIRST_F = ["Ananya", "Diya", "Saanvi", "Aadhya", "Kiara", "Myra", "Lakshmi", "Revathi", "Shalini", "Geeta", "Nandini", "Zara", "Mary", "Bhavana", "Rekha", "Swati", "Pallavi", "Usha", "Farida", "Kavitha"];
export const LAST = ["Sharma", "Nair", "Rao", "Patil", "Hegde", "Khan", "Fernandes", "Mehta", "Gupta", "Das", "Bose", "Shetty", "Kamath", "Naidu", "Pandey", "Mishra", "Banerjee", "Chauhan", "D'Souza", "Prabhu"];
export const REFERRERS: [string, string][] = [
  ["Dr. P. Srinivas", "Neurology"], ["Dr. A. Mathew", "Orthopaedics"], ["Dr. K. Bhatia", "Internal Medicine"],
  ["Dr. R. Ghosh", "Emergency Medicine"], ["Dr. S. Varghese", "Gastroenterology"], ["Dr. N. Chandra", "Obstetrics & Gynaecology"],
  ["Dr. M. Saxena", "Pulmonology"], ["Dr. T. Joshi", "Oncology"], ["Dr. L. Paul", "General Surgery"], ["Dr. V. Agarwal", "Endocrinology"],
];
export const INDICATIONS: Record<string, string[]> = {
  MR: ["Persistent headache, rule out space-occupying lesion", "Low back pain radiating to left leg", "Knee pain after sports injury, ? meniscal tear", "Seizure, first episode", "Neck pain with paraesthesia"],
  CT: ["Head injury after fall", "Acute abdominal pain, ? appendicitis", "Breathlessness, ? pulmonary embolism", "Renal colic", "Chronic cough, ? interstitial lung disease"],
  XR: ["Cough and fever", "Trauma to knee", "Chronic low back pain", "Wrist pain after fall", "Hip pain"],
  US: ["Right upper quadrant pain", "Leg swelling, ? DVT", "Pelvic pain", "Thyroid swelling", "Abnormal LFTs"],
  MG: ["Screening, age 45", "Palpable lump right breast"],
  PET: ["Staging of newly diagnosed lymphoma"],
  FL: ["Dysphagia"],
  DEXA: ["Postmenopausal, osteoporosis screening"],
};
export const CRITICALS: [string, string, string, string][] = [
  ["CT", "Intracranial haemorrhage", "Acute right subdural haematoma measuring 9 mm with 4 mm midline shift.", "Acute right subdural haematoma with mass effect."],
  ["CT", "Pulmonary embolism", "Filling defects in the right lower lobe segmental pulmonary arteries. RV/LV ratio 0.9.", "Acute right lower lobe segmental pulmonary embolism."],
  ["XR", "Pneumothorax", "Large left-sided pneumothorax with 3 cm apical rim. No mediastinal shift.", "Large left pneumothorax."],
];
