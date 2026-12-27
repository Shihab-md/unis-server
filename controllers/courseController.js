import { governed } from "../services/muallama.js";
import { optionalRedis } from "../services/activeEnrollment.js";
import Course from "../models/Course.js";
import getRedis from "../db/redis.js"
import { toCamelCase } from "./commonController.js";

const cleanSubjectCode = (value) => {
  if (value === undefined || value === null) return "";
  return String(value).trim().toUpperCase();
};

const addCourse = async (req, res) => {
  try {
    const {
      code,
      name,
      type,
      remarks,
      fees,
      years,
      subject1Code,
      subject1,
      subject1MaxMark,
      subject1PassMark,
      subject2Code,
      subject2,
      subject2MaxMark,
      subject2PassMark,
      subject3Code,
      subject3,
      subject3MaxMark,
      subject3PassMark,
      subject4Code,
      subject4,
      subject4MaxMark,
      subject4PassMark,
      subject5Code,
      subject5,
      subject5MaxMark,
      subject5PassMark,
      subject6Code,
      subject6,
      subject6MaxMark,
      subject6PassMark,
      subject7Code,
      subject7,
      subject7MaxMark,
      subject7PassMark,
      subject8Code,
      subject8,
      subject8MaxMark,
      subject8PassMark,
      subject9Code,
      subject9,
      subject9MaxMark,
      subject9PassMark,
      subject10Code,
      subject10,
      subject10MaxMark,
      subject10PassMark,
      promotionOrder,
    } = req.body;

    const courseByCode = await Course.findOne({ code: code });
    if (courseByCode != null) {
      return res
        .status(404)
        .json({ success: false, error: "Course Code already exists" });
    }

    const newCourse = new Course({
      code,
      name: toCamelCase(name),
      type,
      remarks: toCamelCase(remarks),
      fees,
      years,
      subject1Code: cleanSubjectCode(subject1Code),
      subject1: toCamelCase(subject1),
      subject1MaxMark,
      subject1PassMark,
      subject2Code: cleanSubjectCode(subject2Code),
      subject2: toCamelCase(subject2),
      subject2MaxMark,
      subject2PassMark,
      subject3Code: cleanSubjectCode(subject3Code),
      subject3: toCamelCase(subject3),
      subject3MaxMark,
      subject3PassMark,
      subject4Code: cleanSubjectCode(subject4Code),
      subject4: toCamelCase(subject4),
      subject4MaxMark,
      subject4PassMark,
      subject5Code: cleanSubjectCode(subject5Code),
      subject5: toCamelCase(subject5),
      subject5MaxMark,
      subject5PassMark,
      subject6Code: cleanSubjectCode(subject6Code),
      subject6: toCamelCase(subject6),
      subject6MaxMark,
      subject6PassMark,
      subject7Code: cleanSubjectCode(subject7Code),
      subject7: toCamelCase(subject7),
      subject7MaxMark,
      subject7PassMark,
      subject8Code: cleanSubjectCode(subject8Code),
      subject8: toCamelCase(subject8),
      subject8MaxMark,
      subject8PassMark,
      subject9Code: cleanSubjectCode(subject9Code),
      subject9: toCamelCase(subject9),
      subject9MaxMark,
      subject9PassMark,
      subject10Code: cleanSubjectCode(subject10Code),
      subject10: toCamelCase(subject10),
      subject10MaxMark,
      subject10PassMark,
      promotionOrder,
    });

    await newCourse.save();

    const redis = await getRedis();
    await redis.set('totalCourses', await Course.countDocuments());

    const totalCoursesList = await Course.find()
      .sort({ code: 1 })
      .select("_id name type fees years code promotionOrder muallama.destination muallamaSource subject1Code subject1 subject1MaxMark subject1PassMark subject2Code subject2 subject2MaxMark subject2PassMark subject3Code subject3 subject3MaxMark subject3PassMark subject4Code subject4 subject4MaxMark subject4PassMark subject5Code subject5 subject5MaxMark subject5PassMark subject6Code subject6 subject6MaxMark subject6PassMark subject7Code subject7 subject7MaxMark subject7PassMark subject8Code subject8 subject8MaxMark subject8PassMark subject9Code subject9 subject9MaxMark subject9PassMark subject10Code subject10 subject10MaxMark subject10PassMark")
      .lean();
    redis.set("courses", JSON.stringify(totalCoursesList), { EX: 60 * 30 });

    return res.status(200).json({ success: true, message: "Course Created Successfully." });
  } catch (error) {
    console.log(error);
    return res
      .status(500)
      .json({ success: false, error: "server error in adding course" });
  }
};

const getCourses = async (req, res) => {
  try {
    const courses = await Course.find().sort({ code: 1 });

    if (courses.length > 0) {
      let subjectsCount = 0;
      for (const course of courses) {
        if (course.subject1) {
          subjectsCount++;
        }
        if (course.subject2) {
          subjectsCount++;
        }
        if (course.subject3) {
          subjectsCount++;
        }
        if (course.subject4) {
          subjectsCount++;
        }
        if (course.subject5) {
          subjectsCount++;
        }
        if (course.subject6) {
          subjectsCount++;
        }
        if (course.subject7) {
          subjectsCount++;
        }
        if (course.subject8) {
          subjectsCount++;
        }
        if (course.subject9) {
          subjectsCount++;
        }
        if (course.subject10) {
          subjectsCount++;
        }

        course._subjectsCount = subjectsCount;
        course.toObject({ virtuals: true });

        subjectsCount = 0;
      }
    }

    return res.status(200).json({ success: true, courses });
  } catch (error) {
    return res
      .status(500)
      .json({ success: false, error: "get courses server error" });
  }
};

const getCoursesFromCache = async (req, res) => {
  try {
    // Admission must see the committed pathway immediately, even if cache eviction timed out.
    const admission = req.query?.studentEntry === "1";
    let courses = admission ? null : await optionalRedis(async redis => JSON.parse(await redis.get("courses")));
    if (!Array.isArray(courses) || !courses.length ||
        !(courses.every(row => row?._id && typeof row.name === "string"))) {
      courses = await Course.find()
        .select("_id name type fees years code promotionOrder muallama.destination muallamaSource subject1Code subject1 subject1MaxMark subject1PassMark subject2Code subject2 subject2MaxMark subject2PassMark subject3Code subject3 subject3MaxMark subject3PassMark subject4Code subject4 subject4MaxMark subject4PassMark subject5Code subject5 subject5MaxMark subject5PassMark subject6Code subject6 subject6MaxMark subject6PassMark subject7Code subject7 subject7MaxMark subject7PassMark subject8Code subject8 subject8MaxMark subject8PassMark subject9Code subject9 subject9MaxMark subject9PassMark subject10Code subject10 subject10MaxMark subject10PassMark")
        .sort({ name: 1 })
        .lean();
      if (!admission) await optionalRedis(redis => redis.set("courses", JSON.stringify(courses), { EX: 60 * 10 }));
    }
    return res.status(200).json({ success: true, courses });
  } catch (error) {
    console.log(error);
    return res
      .status(500)
      .json({ success: false, error: "get courses server error" });
  }
};

const getCourse = async (req, res) => {
  const { id } = req.params;
  try {
    let course = await Course.findById({ _id: id });
    return res.status(200).json({ success: true, course });
  } catch (error) {
    return res
      .status(500)
      .json({ success: false, error: "get courses server error" });
  }
};

const updateCourse = async (req, res) => {
  try {
    const { id } = req.params;
    const {
      name,
      type,
      remarks,
      fees,
      years,
      subject1Code,
      subject1,
      subject1MaxMark,
      subject1PassMark,
      subject2Code,
      subject2,
      subject2MaxMark,
      subject2PassMark,
      subject3Code,
      subject3,
      subject3MaxMark,
      subject3PassMark,
      subject4Code,
      subject4,
      subject4MaxMark,
      subject4PassMark,
      subject5Code,
      subject5,
      subject5MaxMark,
      subject5PassMark,
      subject6Code,
      subject6,
      subject6MaxMark,
      subject6PassMark,
      subject7Code,
      subject7,
      subject7MaxMark,
      subject7PassMark,
      subject8Code,
      subject8,
      subject8MaxMark,
      subject8PassMark,
      subject9Code,
      subject9,
      subject9MaxMark,
      subject9PassMark,
      subject10Code,
      subject10,
      subject10MaxMark,
      subject10PassMark,
      promotionOrder,
    } = req.body;

    const course = await Course.findById({ _id: id });
    if (!course) {
      return res
        .status(404)
        .json({ success: false, error: "Course not found." });
    }

    const current = course;
    if (current && (governed(current) || current.name?.trim().toLowerCase() === "muallama") &&
        (Number(years) !== current.years || (governed(current) && (type !== current.type || name !== current.name))))
      return res.status(409).json({ success:false, error:"Use the pathway settings. Course identity and duration are protected." });
    const updateCourse = await Course.findByIdAndUpdate({ _id: id, years: current?.years }, {
      name: toCamelCase(name),
      type,
      remarks: toCamelCase(remarks),
      fees,
      years,
      subject1Code: cleanSubjectCode(subject1Code),
      subject1: toCamelCase(subject1),
      subject1MaxMark,
      subject1PassMark,
      subject2Code: cleanSubjectCode(subject2Code),
      subject2: toCamelCase(subject2),
      subject2MaxMark,
      subject2PassMark,
      subject3Code: cleanSubjectCode(subject3Code),
      subject3: toCamelCase(subject3),
      subject3MaxMark,
      subject3PassMark,
      subject4Code: cleanSubjectCode(subject4Code),
      subject4: toCamelCase(subject4),
      subject4MaxMark,
      subject4PassMark,
      subject5Code: cleanSubjectCode(subject5Code),
      subject5: toCamelCase(subject5),
      subject5MaxMark,
      subject5PassMark,
      subject6Code: cleanSubjectCode(subject6Code),
      subject6: toCamelCase(subject6),
      subject6MaxMark,
      subject6PassMark,
      subject7Code: cleanSubjectCode(subject7Code),
      subject7: toCamelCase(subject7),
      subject7MaxMark,
      subject7PassMark,
      subject8Code: cleanSubjectCode(subject8Code),
      subject8: toCamelCase(subject8),
      subject8MaxMark,
      subject8PassMark,
      subject9Code: cleanSubjectCode(subject9Code),
      subject9: toCamelCase(subject9),
      subject9MaxMark,
      subject9PassMark,
      subject10Code: cleanSubjectCode(subject10Code),
      subject10: toCamelCase(subject10),
      subject10MaxMark,
      subject10PassMark,
      promotionOrder,
    })

    if (!updateCourse) {
      return res
        .status(404)
        .json({ success: false, error: "Course update failed." });
    }

    await optionalRedis(redis=>redis.del("courses"));
    return res.status(200).json({ success: true, message: "Course details updated Successfully." })

  } catch (error) {
    return res
      .status(500)
      .json({ success: false, error: "Update courses server error" });
  }
};

const deleteCourse = async (req, res) => {
  try {
    const { id } = req.params;
    const deleteCourse = await Course.findById({ _id: id })
    if (governed(deleteCourse)) return res.status(409).json({success:false,error:"Course is used in a progression pathway."});
    const removed = await Course.deleteOne({_id:id,"muallama.destination":{$exists:false},muallamaSource:{$exists:false}});
    if (!removed.deletedCount) return res.status(409).json({success:false,error:"Course changed. Reload."});

    const redis = await getRedis();
    await redis.set('totalCourses', await Course.countDocuments());

    return res.status(200).json({ success: true, deleteCourse })
  } catch (error) {
    return res.status(500).json({ success: false, error: "delete Course server error" })
  }
}

export { addCourse, getCourses, getCourse, updateCourse, deleteCourse, getCoursesFromCache };
