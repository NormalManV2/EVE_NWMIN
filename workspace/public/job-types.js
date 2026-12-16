export const jobTypes = {
    Manufacturing: { fields: [], start: "Claim production", finish: "Ready for pickup" },
    PI: { fields: ["System", "Planet", "Customs office", "Receiving pilot"], start: "Mark colony batch ready" },
    Mining: { fields: ["System", "Belt or moon"], start: "Claim mining run", finish: "Ore ready for pickup" },
    Refining: { fields: ["Refinery", "Ore feedstock", "Ore received (units)"], start: "Claim refining job", finish: "Minerals ready for pickup" },
    Hauling: { fields: ["Cargo volume (m³)"], start: "Mark cargo ready" }
};
export const costFields = ["Materials", "Installation", "Hauling", "Other costs", "Sales fees", "Sale proceeds"];

