import { getCollections } from "../config/db.js";
import { HttpError } from "../utils/httpError.js";
import { createSession } from "../utils/session.js";

const view = ({ _id, name, email, photoURL, role, isSuperAdmin = false, createdAt }) => ({
  _id,
  name,
  email,
  photoURL,
  role,
  isSuperAdmin,
  createdAt,
});

const DUPLICATE = 11000;
const findByEmail = (email) => getCollections().users.findOne({ email }, { sort: { createdAt: 1 } });

const register = async ({ uid, email, name, photoURL }) => {
  const now = new Date();
  const user = {
    name: name?.trim().slice(0, 80) || email.split("@")[0],
    email,
    photoURL: photoURL ?? "",
    firebaseUid: uid,
    role: "user",
    isFraud: false,
    createdAt: now,
    updatedAt: now,
  };
  try {
    await getCollections().users.insertOne(user);
    return user;
  } catch (error) {
    // Another request made this person a moment ago.
    if (error.code === DUPLICATE) return findByEmail(email);
    throw error;
  }
};

/** Who someone is comes only from the token Firebase signed, never from anything else in the request. */
export const logIn = (verifyIdToken) => async (req, res) => {
  const person = await verifyIdToken(req.body.idToken);
  if (!person.emailConfirmed) throw new HttpError(403, "Confirm your email address first. We sent you a link.");

  const known = await findByEmail(person.email);
  if (known && known.firebaseUid !== person.uid) {
    await getCollections().users.updateOne({ _id: known._id }, { $set: { firebaseUid: person.uid } });
  }
  const user = known ?? (await register(person));
  res.status(known ? 200 : 201).json({ success: true, token: await createSession(user), user: view(user) });
};

/**
 * Ends every session this person has, so a copied one stops working too. Their other devices are still
 * logged in to Firebase and get a new session by themselves.
 */
export const logOut = async (req, res) => {
  await getCollections().users.updateOne({ _id: req.user._id }, { $inc: { sessionVersion: 1 } });
  res.json({ success: true, message: "Logged out" });
};

export const updateProfile = async (req, res) => {
  const { name, photoURL } = req.body;
  const user = await getCollections().users.findOneAndUpdate(
    { _id: req.user._id },
    { $set: { name, photoURL, updatedAt: new Date() } },
    { returnDocument: "after" },
  );
  res.json({ success: true, message: "Profile saved", user: view(user) });
};
