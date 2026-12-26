import { optionalRedis } from "../services/activeEnrollment.js";
import Institute from "../models/Institute.js";
import getRedis from "../db/redis.js"
import { normalizePersonalName, toCamelCase } from "./commonController.js";

const addInstitute = async (req, res) => {
  try {
    const {
      iCode,
      name,
      type,
      contactNumber,
      email,
      address,
      district,
      incharge1,
      incharge1Number,
      incharge2,
      incharge2Number,
    } = req.body;

    const instituteByCode = await Institute.findOne({ iCode: iCode });
    if (instituteByCode != null) {
      return res
        .status(404)
        .json({ success: false, error: "Institute Code already exists" });
    }

    const newInstitute = new Institute({
      iCode,
      name,
      type,
      contactNumber,
      email,
      address: toCamelCase(address),
      district: toCamelCase(district),
      incharge1: normalizePersonalName(incharge1),
      incharge1Number,
      incharge2: normalizePersonalName(incharge2),
      incharge2Number,
    });

    await newInstitute.save();

    const redis = await getRedis();
    await redis.set('totalInstitutes', await Institute.countDocuments());

    const totalInstitutesList = await Institute.find()
      .sort({ iCode: 1 })
      .select("_id name type iCode")
      .lean();
    redis.set("institutes", JSON.stringify(totalInstitutesList), { EX: 60 * 30 });

    return res.status(200).json({ success: true, message: "Institute Created Successfully." });
  } catch (error) {
    console.log(error);
    return res
      .status(500)
      .json({ success: false, error: "server error in adding institute" });
  }
};

const getInstitutes = async (req, res) => {
  try {
    const institutes = await Institute.find();
    return res.status(200).json({ success: true, institutes });
  } catch (error) {
    return res
      .status(500)
      .json({ success: false, error: "get institutes server error" });
  }
};

const getInstitutesFromCache = async (req, res) => {
  try {
    let institutes = await optionalRedis(async redis => JSON.parse(await redis.get("institutes")));
    if (!Array.isArray(institutes) || !institutes.length ||
        !(institutes.every(row => row?._id && typeof row.name === "string"))) {
      institutes = await Institute.find().sort({ iCode: 1 }).select("_id name type iCode").lean();
      await optionalRedis(redis => redis.set("institutes", JSON.stringify(institutes), { EX: 60 * 30 }));
    }
    return res.status(200).json({ success: true, institutes });
  } catch (error) {
    return res
      .status(500)
      .json({ success: false, error: "get institutes server error" });
  }
};

const getInstitute = async (req, res) => {
  const { id } = req.params;
  try {
    let institute = await Institute.findById({ _id: id });
    return res.status(200).json({ success: true, institute });
  } catch (error) {
    return res
      .status(500)
      .json({ success: false, error: "get institutes server error" });
  }
};

const updateInstitute = async (req, res) => {
  try {
    const { id } = req.params;
    const { name,
      type,
      contactNumber,
      email,
      address,
      district,
      incharge1,
      incharge1Number,
      incharge2,
      incharge2Number, } = req.body;

    const institute = await Institute.findById({ _id: id });
    if (!institute) {
      return res
        .status(404)
        .json({ success: false, error: "Institute not found." });
    }

    const updateInstitute = await Institute.findByIdAndUpdate({ _id: id }, {
      name,
      type,
      contactNumber,
      email,
      address: toCamelCase(address),
      district: toCamelCase(district),
      incharge1: normalizePersonalName(incharge1),
      incharge1Number,
      incharge2: normalizePersonalName(incharge2),
      incharge2Number,
    })

    if (!updateInstitute) {
      return res
        .status(404)
        .json({ success: false, error: "document not found" });
    }

    return res.status(200).json({ success: true, message: "Institute details updated Successfully." })

  } catch (error) {
    return res
      .status(500)
      .json({ success: false, error: "update institutes server error" });
  }
};

const deleteInstitute = async (req, res) => {
  try {
    const { id } = req.params;
    const deleteInstitute = await Institute.findById({ _id: id })
    await deleteInstitute.deleteOne();

    const redis = await getRedis();
    await redis.set('totalInstitutes', await Institute.countDocuments());

    return res.status(200).json({ success: true, deleteInstitute })
  } catch (error) {
    return res.status(500).json({ success: false, error: "delete Institute server error" })
  }
}

export { addInstitute, getInstitutes, getInstitute, updateInstitute, deleteInstitute, getInstitutesFromCache };
